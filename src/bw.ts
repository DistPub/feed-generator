import { formatDate, getDB, getOffsetDate, storage } from './dbpool'
import { getDid, seq, urlPattern } from './config'
import { Database } from './db'
import { sql } from 'kysely'

export async function getBW(did: string, fallback: boolean = true) {
    let today = new Date()
    const query = async (db) => {
        return await (db.selectFrom('black_white')
        .selectAll()
        .where('black_white.did', '=', did)
        .execute())
    }
    let rows = await query(await getDB(formatDate(today)))

    if (rows.length === 0) {
        // look others
        for (let offset of [1, 2, 3, 4, 5, 6]) {
            rows = await query(await getDB(formatDate(getOffsetDate(today, offset))))
            if (rows.length) {
                await putBW(rows)
                break
            }
        }
    }

    if (rows.length) {
        return rows[0]
    }
    // try to restore
    const url = new URL('https://api.bsky.app/xrpc/com.atproto.label.queryLabels')
    url.searchParams.set('uriPatterns', did)
    url.searchParams.set('sources', process.env.LABELER_DID as string)
  try {
    const res = await fetch(url)
    const data = await res.json() as any
    if (!data.error) {
      const labels = data.labels.map(item => item.val)
      let bot = -1
      let nsfw = -1
      let needRestore = false
      if (labels.includes('bot')) {
        bot = 1
        needRestore = true
      } else if(labels.includes('not-bot')) {
        bot = 0
        needRestore = true
      }
      if (labels.includes('nsfw')) {
        nsfw = 1
        needRestore = true
      } else if(labels.includes('not-nsfw')) {
        nsfw = 0
        needRestore = true
      }
      const ret = {did, bot, nsfw}
      if (needRestore) {
        await putBW([ret])
      }
      return ret
    }
    // 远端返回 error 时兜底为未知，避免调用方拿到 undefined
    return { did, bot: -1, nsfw: -1 }
  } catch (error) {
    console.error(`restore from bsky labels error ${url.toString()}`, error)
    if (fallback) {
      return { did, bot: -1, nsfw: -1 }
    } else {
      throw Error(`getBW restore error`)
    }
  }
}

export async function putBW(values: any) {
    let today = new Date()
    let db = await getDB(formatDate(today))
    await (db.insertInto('black_white')
    .values(values)
    .onConflict((oc) => (
        oc.column('did').doUpdateSet((eb) => (
            {
                bot: eb.ref('excluded.bot'),
                nsfw: eb.ref('excluded.nsfw')
            }
        )
    )))
    .execute())

    // emit event
    let labels: any = []
    for (let item of values) {
      if (item.bot !== -1) {
        labels.push({
          uri: item.did,
          val: item.bot === 1 ? 'not-bot' : 'bot',
          neg: true,
          cts: new Date().toISOString()
        })
        labels.push({
          uri: item.did,
          val: item.bot === 1 ? 'bot' : 'not-bot',
          cts: new Date().toISOString()
        })
      }
      if (item.nsfw !== -1) {
        labels.push({
          uri: item.did,
          val: item.nsfw === 1 ? 'not-nsfw' : 'nsfw',
          neg: true,
          cts: new Date().toISOString()
        })
        labels.push({
          uri: item.did,
          val: item.nsfw === 1 ? 'nsfw' : 'not-nsfw',
          cts: new Date().toISOString()
        })
      }
    }
    labels = labels.map(item => (signLabel({src: process.env.LABELER_DID, ...item})))
    let events = [{ seq: new Date().getTime(), labels}]
    seq.emit('events', events)
}

export async function isBot(did: string, fallback: boolean = true) {
    // try cache
    let ret = await getBW(did, fallback)
    if (ret.bot !== -1) {
        return ret.bot
    }

    // compute
    return await computeBot(did, ret)
}

export async function removeFromDB(did: string) {
  const db = storage.main as Database
  await db.deleteFrom('post')
      .where('post.author', '=', did)
      .execute()
  await db.deleteFrom('mod_image_post')
      .where('mod_image_post.author', '=', did)
      .execute()
  await db.deleteFrom('report_image_post')
      .where('report_image_post.author', '=', did)
      .execute()
}

// 单帖富文本垃圾阈值：tag facet 数 + link facet 数 + 外部链接数 达到该值判 bot
// （收录链路 subscription.ts 与 computeBot 的内容级检查共用同一口径）
export const SPAM_FACET_COUNT = 5

// 提取帖子的真实标签数组：先把所有 facet 的 features 拍平，取
// app.bsky.richtext.facet#tag 类型，再对每个 tag 值按 # 二次拆分。
// 原因：微博式连写标签（#绿帽#淫妻#试探#...，# 之间无空格）在协议层只会
// 生成一个 tag facet（取值到首个空白字符为止），必须按内部 # 拆开才是
// 用户视觉上的真实标签，否则数量阈值与不良标签黑名单都会被绕过。
// 拆分后去掉首尾空白与空串；空 tag（纯 # 或 ## 边界）直接丢弃。
export function extractTags(facets: any[] | undefined | null): string[] {
    const features = (facets ?? [])
        .map((f: any) => f.features)
        .reduce((s: any[], t: any) => [...s, ...t], [])
    const rawTags = features
        .filter((f: any) => f.$type === 'app.bsky.richtext.facet#tag')
        .map((f: any) => f.tag)
        .filter((t: any) => typeof t === 'string' && t !== '')
    return rawTags
        .flatMap((t: string) => t.split('#'))
        .map((t: string) => t.trim())
        .filter((t: string) => t !== '')
}

// 检查 getAuthorFeed 返回的帖子列表里是否存在即时封禁信号：
// 1) 任一帖子 tag facet 命中不良标签（isNotGoodTag）
// 2) 任一帖子 tag 数 + link facet 数 + 外部链接数达到 SPAM_FACET_COUNT
// 命中返回 true。用于 computeBot 在已拉取的最近 30 帖上做回溯式内容检查，
// 弥补收录链路只能拦截新帖的盲区（如不良标签黑名单晚于发帖更新）。
// 注意：转发项（带 reason）的 record 来自原作者，必须跳过避免误伤。
export async function feedHasBadSignal(feed: any[]): Promise<boolean> {
    for (let item of feed) {
        if (item.reason) continue
        const record = item.post?.record
        if (!record) continue
        // 按 # 二次拆分得到真实标签数组（连写标签在协议层只算一个 facet）
        const tags = extractTags(record.facets)
        for (let tag of tags) {
            if (await isNotGoodTag(tag)) return true
        }
        const linkCount = (record.facets ?? [])
          .flatMap((f: any) => f.features ?? [])
          .filter((f: any) => f.$type === 'app.bsky.richtext.facet#link')
          .length
        const externalCount = record.embed?.external ? 1 : 0
        if (tags.length + linkCount + externalCount >= SPAM_FACET_COUNT) return true
    }
    return false
}

export async function computeBot(did: string, ret: any = undefined) {
    if (ret === undefined) ret = await getBW(did)
    // check topic
    const post_not_good_topic = await authorPostNotGoodTopic(did)
    if (post_not_good_topic) {
      ret.bot = 1
      await putBW([ret])
      await removeFromDB(did)
      return ret.bot
    }

    let url = `${process.env.PUBLIC_API}/xrpc/app.bsky.feed.getAuthorFeed?actor=${did}&filter=posts_no_replies&includePins=false&limit=30`
    let response = await fetch(url)
    let data = await response.json() as any
    if (data.error) {
        return -1
    }

    // 内容级即时检查（与收录链路同口径）：不良标签 / 单帖富文本垃圾阈值。
    // 属内容判定，不依赖帖子数量，放在"不足 4 帖提前返回"之前
    if (await feedHasBadSignal(data.feed)) {
      ret.bot = 1
      await putBW([ret])
      await removeFromDB(did)
      return ret.bot
    }

    if (data.feed.length < 4) {
        return -1
    }

    // check frequncy
    const registerTime = (new Date(data.feed[0].post.author.createdAt)).getTime()
    const nowTime = (new Date()).getTime()
    let newUser = true
    if ((nowTime - registerTime)/1000/3600/24 > 7 || data.feed.length >= 13) {
      newUser = false
    }
    let t = 1
    let idx = 0
    const window = newUser ? 4 : 13
    const unit = newUser ? 60 : 3600
    while ((data.feed.length - idx) >= window) {
      const segments: any[] = data.feed.slice(idx, idx + window)
      const [a, b] = [segments.shift(), segments.pop()]
      const a_time = (new Date(a.post.record.createdAt)).getTime()
      const b_time = (new Date(b.post.record.createdAt)).getTime()
      t = (a_time - b_time)/(window - 1)/1000/unit
      if (t < 1) break
      idx ++
    }
    ret.bot = t < 1 ? 1 : 0

    if (ret.bot) {
      await putBW([ret])
      await removeFromDB(did)
      return ret.bot
    }

    // check content link percentage
    let counter = 0
    for (let feed of data.feed) {
      if (feed.post.record?.facets) {
        const facets_types = feed.post.record.facets.map(item => item.features).reduce((s, t) => [...s, ...t], []).map(item => item.$type)
        if (facets_types.includes('app.bsky.richtext.facet#link')) {
          counter += 1
          continue
        }
      }

      if (feed.post.record?.embed) {
        if (feed.post.record.embed.$type === 'app.bsky.embed.external') {
          counter += 1
          continue
        }
      }

      if (urlPattern.test(feed.post.record.text)) {
        counter += 1
        continue
      }
    }

    if (counter >= (data.feed.length * 0.8) && !newUser) {
      ret.bot = 1
    }

    await putBW([ret])

    if (ret.bot) {
      await removeFromDB(did)
    }
    return ret.bot
}

const nsfw_labels: string[] = [
  "porn",
  "sexual",
  "nudity",
]
// postUri 可选：传入帖子完整 uri 时精确查询该帖（MOD_API 已临时禁用通配符 uriPatterns 查询，
// 通配查询会直接报错导致自动判定恒为未知）；不传时保持原有按作者通配查询的兜底行为
async function fetchModRs(did: string, postUri?: string) {
  let aturi = postUri ?? `at://${did}/app.bsky.feed.post/*`
  let url = `${process.env.MOD_API}/xrpc/com.atproto.label.queryLabels?uriPatterns=${encodeURIComponent(aturi)}&limit=50`

  let data;
  try {
    const response = await fetch(url)
    data = await response.json() as any
    if (!data.labels) {
      throw Error(`no labels, data is ${JSON.stringify(data)}`)
    }
  } catch (error) {
    console.error(`fetch mod error ${url}`, error)
    return -1
  }

  let labels = data.labels.filter(item => {
    return nsfw_labels.includes(item.val)
  })

  // check labeled uri if exists or not
  let uris = labels.map(item => `uris=${encodeURIComponent(item.uri)}`)
  for (let i = 0; i < uris.length; i += 25) {
    let url = `${process.env.PUBLIC_API}/xrpc/app.bsky.feed.getPosts?${uris.slice(i, i + 25).join('&')}`
    let response = await fetch(url)
    let data = await response.json() as any
    // ignore missing
    if (data.posts && data.posts.filter(item => !item.missing).length > 0) {
      return 1
    }
  }
  return 0
}

export async function isNSFW(did: string, useCache: boolean = true, postUri?: string) {
    // try cache
    let ret = await getBW(did)

    if (useCache && ret.nsfw === 1) {
      return 1
    }

    if (useCache && ret.nsfw === 0) {
      if (await fetchModRs(did, postUri) === 1) {
        ret.nsfw = 1
        await putBW([ret])
      }
      return ret.nsfw
    }

    let nsfw = await fetchModRs(did, postUri)

    if (nsfw === 1) {
      ret.nsfw = 1
      await putBW([ret])
      return nsfw
    }
    return -1
}

import { cntld } from './country'

export async function isNotChineseWebsite(hostname: string) {
    const parts = hostname.toLowerCase().split('.');
    const tld = `.${parts.pop()}`
    if (!cntld.includes(tld)) return true

    let db = await getDB('not.db', false, false)
    const figs = hostname.toLowerCase().split('.')
    const domains = [hostname]
    while (figs.length > 1) {
      domains.push(`*.${figs.join('.')}`)
      figs.shift()
    }
    let rows = await db.selectFrom('not_chinese_website')
    .selectAll()
    .where('not_chinese_website.hostname', 'in', domains)
    .execute()
    return rows.length > 0
}

export async function authorPostNotGoodTopic(author: string, topics: string[] = []) {
  const db = storage.main as Database
  if (topics.length === 0) {
    const rows = await db.selectFrom('topic')
      .select('topic')
      .where('uri', 'like', `at://${author}/%`)
      .groupBy('topic')
      .execute()
    topics.push(...rows.map(r => r.topic))
  }
  for (let topic of topics) {
    if (await isNotGoodTopic(topic)) {
      return true
    }
  }
  return false
}

export async function isNotGoodTopic(topic: string) {
  let db = await getDB('not.db', false, false)
  let rows = await db.selectFrom('not_good_topic')
  .selectAll()
  .where('not_good_topic.topic', '=', topic)
  .execute()
  return rows.length
}

// 不良标签列表存于 not.db 的 not_good_tag 表（gh actions 生成，随 not.db 定时同步），
// 列表侧统一存不带 # 的小写裸标签；比较时归一化：去首尾 # + 转小写。
// 注意 facet 的 tag 字段规范上不带 #，但双井号标签（##xx）及部分第三方客户端
// 生成的 #xx# 会带，统一剥掉保证口径一致。
// 表存在性做模块级缓存，not.db 同步替换后需调 invalidateNotGoodTagCache 刷新
let notGoodTagTableExists: boolean | null = null
export function invalidateNotGoodTagCache() {
  notGoodTagTableExists = null
}
export async function isNotGoodTag(tag: string) {
  let db = await getDB('not.db', false, false)
  if (notGoodTagTableExists === null) {
    const tables = await sql<{ name: string }>`select name from sqlite_master where type = 'table' and name = 'not_good_tag'`.execute(db)
    notGoodTagTableExists = tables.rows.length > 0
    if (!notGoodTagTableExists) {
      console.warn('not.db missing not_good_tag table, skip tag check')
    }
  }
  if (!notGoodTagTableExists) {
    return false
  }
  const normalized = tag.toLowerCase().replace(/^#+/, '').replace(/#+$/, '')
  const rows = await db.selectFrom('not_good_tag')
  .selectAll()
  .where('not_good_tag.tag', '=', normalized)
  .execute()
  return rows.length
}

export async function bufferBanTopic(uri: string, db: Database, buffer: number = 3600000) {
  let data = await db
    .selectFrom('topic')
    .select(['topic', 'time'])
    .where('uri', '=', uri)
    .execute()

  if (data.length === 0) {
    console.warn(`not found topic by uri: ${uri}, only ban report uri author`)
    const did = getDid(uri)
    const ret = await getBW(did)
    ret.bot = 1
    await putBW([ret])
    await removeFromDB(did)
    return
  }

  const banTopics = data.map(row => row.topic)
  const ltime = data[0].time - buffer
  const gtime = data[0].time + buffer
  const rows = await db
    .selectFrom('topic')
    .selectAll()
    .where('topic', 'in', banTopics)
    .where('time', '>=', ltime)
    .where('time', '<=', gtime)
    .execute();
  const dids = [...new Set(rows.map(r => r.uri).map(uri => getDid(uri)))];

  for (let did of dids) {
    const ret = await getBW(did)
    ret.bot = 1
    await putBW([ret])
    await removeFromDB(did)
  }
  console.log(`topic buffer ban ${dids.length} did`)
}

export async function addNotGoodTopics(topics: string[]) {
  let db = await getDB('not.db', false, false)
  await db
    .insertInto('not_good_topic')
    .values(topics.map(topic => {
      return {
        topic
      }
    }))
    .onConflict((oc) => oc.doNothing())
    .execute()
}

export async function isNotGoodUser(did: string, emit: boolean = false) {
  let db = await getDB('not.db', false, false)
  let rows = await db.selectFrom('not_good_user')
  .selectAll()
  .where('not_good_user.did', '=', did)
  .execute()
  let ret = rows.length

  if (emit) {
    let labels: any = []
    if (ret) {
      labels.push({
        uri: did,
        val: 'not-good',
        cts: new Date().toISOString()
      })
    } else {
      labels.push({
        uri: did,
        val: 'not-good',
        neg: true,
        cts: new Date().toISOString()
      })
    }
    labels = labels.map(item => (signLabel({src: process.env.LABELER_DID, ...item})))
    let events = [{ seq: new Date().getTime(), labels}]
    seq.emit('events', events)
  }
  return ret
}

import { sha256 } from "@noble/hashes/sha256";
import { secp256k1 as k256 } from "@noble/curves/secp256k1"
import { cborEncode } from '@atproto/common'
import { signKey } from './config'

export function k256Sign(privateKey: Uint8Array, msg: Uint8Array): Uint8Array {
	const msgHash = sha256(msg);
	const sig = k256.sign(msgHash, privateKey, { lowS: true });
	return sig.toCompactRawBytes();
}

export function signLabel(label) {
  const toSign = {...label, ver: 1};
	const bytes = cborEncode(toSign);
	const sig = k256Sign(signKey, bytes);
	return { ...toSign, sig };
}
