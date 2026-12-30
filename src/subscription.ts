import {
  OutputSchema as RepoEvent,
  isCommit,
} from './lexicon/types/com/atproto/sync/subscribeRepos'
import { CreateOp, FirehoseSubscriptionBase, getOpsByType, OperationsByType } from './util/subscription'
import { authorPostNotGoodTopic, getBW, isBot, isNSFW, isNotChineseWebsite, isNotGoodTag, isNotGoodUser, putBW, removeFromDB, signLabel } from './bw'
import { Record } from './lexicon/types/app/bsky/feed/post';
import { getDid, getPostByUri, seq } from './config';
import { delayToSync, getDB } from './dbpool';
import { tokenize, removeUrlsAndMentions, zhTokenSeparator, getTopics } from './topic';
import { Database } from './db';
import { detect } from 'tinyld'

// 白名单式中文判定：必须含汉字；除汉字外仅允许字母数字/标点/符号/空白/
// 常见 emoji（含 ZWJ 序列、变体选择符、肤色修饰、区域指示符旗帜、按键组合符），
// 以及中文社区通行字符：全角字母数字（ＡＢＣ１２３）、注音（ㄅㄆㄇ）、
// 圈号数字（①②③ 等 \p{No}）、零宽空格/零宽不连字。
// 日/韩假名、谚文及其他非白名单字符一律拒绝；s 标志使前瞻跨行匹配。
const regex = /^(?=.*\p{Script=Han})[\p{Script=Han}\p{Script=Bopomofo}\u00B7\u02C7\u02C9-\u02CB\u02D9a-zA-Z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A\p{P}\p{S}\p{Z}\s\p{No}\u200B\u200C\u200D\uFE0E\uFE0F\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u20E3]*$/su;

// 单帖富文本垃圾阈值：tag facet 数 + link facet 数 + 外部链接数 达到该值判 bot
const SPAM_FACET_COUNT = 5

function getEmbedImgurls(author: string, embed: any, comeFromSub: boolean) {
  let imgUrls: any = null
  if (embed?.images) {
    const images = embed.images as Array<any>
    const imgLinks = images.map(item => {
      return `https://fatesky-cdn.hukoubook.com/img/feed_thumbnail/plain/${author}/${comeFromSub ? item.image.ref : item.image.ref.$link}`
    })
    imgUrls = imgLinks.join()
  }

  else if (embed?.items) {
    // app.bsky.embed.gallery 图库嵌入，字段名是 items（不是 images）
    const items = embed.items as Array<any>
    const imgLinks = items.filter(item => item?.image).map(item => {
      return `https://fatesky-cdn.hukoubook.com/img/feed_thumbnail/plain/${author}/${comeFromSub ? item.image.ref : item.image.ref.$link}`
    })
    imgUrls = imgLinks.length ? imgLinks.join() : null
  }

  else if (embed?.video) {
    const video = embed.video as any
    imgUrls = `https://fatesky-cdn.hukoubook.com/watch/${author}/${comeFromSub ? video.ref : video.ref.$link }/thumbnail.jpg`
  }

  else if (embed?.external) {
    const external = embed.external as any
    if (external?.thumb) {
      imgUrls = `https://fatesky-cdn.hukoubook.com/img/feed_thumbnail/plain/${author}/${comeFromSub ? external.thumb.ref : external.thumb.ref.$link}`
    }
  }

  return imgUrls
}

export async function getPostImgurls(post: CreateOp<Record>, comeFromSub: boolean = true, isTop: boolean = true) {
  let imgUrls: any = null

  if (post.record?.embed?.record) {
    imgUrls = getEmbedImgurls(post.author, post.record.embed?.media, comeFromSub)

    if (isTop) {
      let record: any = post.record.embed.record
      let uri = record.uri || record.record.uri
      let subPost = await getPostByUri(uri)

      if (subPost) {
        let subImgUrls = await getPostImgurls(subPost, false, false)

        if (subImgUrls) {
          if (imgUrls) {
            imgUrls += `;${subImgUrls}`
          } else {
            imgUrls = subImgUrls
          }
        }
      }
    }
  } else {
    imgUrls = getEmbedImgurls(post.author, post.record?.embed, comeFromSub)
  }

  return imgUrls
}

export async function computeTopic(post: CreateOp<Record>, imgUrls: string | null, db: Database) {
  // text topics
  const topics = getTopics(zhTokenSeparator(tokenize(removeUrlsAndMentions(post.record.text))))
  // text+image topics
  if (imgUrls) {
    const authorImgs = imgUrls.split(';')[0].split(',')
    try {
      const ocrRes = await fetch('http://127.0.0.1:8000/ocr', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ urls: authorImgs }),
      });
      const data: any = await ocrRes.json();
      const ocrText = data.text.join(' ').trim()
      if (ocrText.length) {
        const ocrTopics = getTopics(zhTokenSeparator(tokenize(removeUrlsAndMentions(`${post.record.text} ${ocrText}`))))
        topics.push(...ocrTopics)
      }
    } catch (e) {
      console.error('getocrTopics failed:', e);
    }
  }

  if (topics.length) {
    await db
      .insertInto('topic')
      .values(topics.map(topic => {
        return {
          topic,
          uri: post.uri,
          time: Date.now()
        }
      }))
      .onConflict((oc) => oc.doNothing())
      .execute()
  }
  return topics
}

function getTextWithoutLink(record: Record) {
  const facets = record.facets ?? []
  const links = facets.filter(item => {
    const types = item.features.map(feature => feature.$type)
    return types.includes('app.bsky.richtext.facet#link')
  })
  const ignores = links.map(item => item.index)
  return stripRanges(record.text, ignores)
}

// 去掉所有 facet（link/mention/tag）覆盖的区间，用于判断正文是否只剩富文本
function getTextWithoutFacets(record: Record) {
  const ignores = (record.facets ?? []).map(item => item.index)
  return stripRanges(record.text, ignores)
}

// AT Protocol facet 的 byteStart/byteEnd 是 UTF-8 字节偏移（byteEnd 排他），
// 需换算为 JS 字符串（UTF-16 code unit）索引后才能用 slice 正确切除
const utf8Encoder = new TextEncoder()
function utf8OffsetToIndex(str: string, byteOffset: number): number {
  let bytes = 0
  let units = 0
  for (const ch of str) {
    const chBytes = utf8Encoder.encode(ch).length
    if (bytes + chBytes > byteOffset) break
    bytes += chBytes
    units += ch.length
  }
  return units
}

// 去掉给定区间（每个合并后区间替换为单个空格），自动处理乱序、重叠、越界
function stripRanges(str: string, ignores: Array<{ byteStart: number, byteEnd: number }>) {
  const ranges = ignores
    .map(item => {
      return {
        s: Math.max(0, utf8OffsetToIndex(str, item.byteStart)),
        e: Math.min(str.length, utf8OffsetToIndex(str, item.byteEnd)),
      }
    })
    .filter(item => item.e > item.s)
    .sort((a, b) => a.s - b.s)

  // 合并重叠/相邻区间
  const merged: Array<{ s: number, e: number }> = []
  for (const range of ranges) {
    const last = merged[merged.length - 1]
    if (last && range.s <= last.e) {
      if (range.e > last.e) last.e = range.e
    } else {
      merged.push({ ...range })
    }
  }

  let out = ''
  let pos = 0
  for (const range of merged) {
    out += str.slice(pos, range.s) + ' '
    pos = range.e
  }
  out += str.slice(pos)
  return out
}

export class FirehoseSubscription extends FirehoseSubscriptionBase {
  async handlePostToDelete(ops: OperationsByType) {
    const postsToDelete = ops.posts.deletes.map((del) => del.uri)
    if (postsToDelete.length > 0) {
      await this.db
        .deleteFrom('post')
        .where('uri', 'in', postsToDelete)
        .execute()
    }
  }
  async handlePostToCreate(ops: OperationsByType) {
    let postsToCreate = ops.posts.creates
      .filter((create) => {
        // no reply
        return create.record.reply === undefined
      })
      .filter((create) => {
        // no ref with nothing
        if ((create.record?.embed?.record || create.record?.embed?.external) && (!create.record.embed?.media)) {
          const text: string = getTextWithoutLink(create.record)
          if (text.trim() === '') {
            return false
          }
        }
        // 有 facets 的帖子：去掉所有 facet 覆盖区间后，正文为空/空白则丢弃
        if (create.record?.facets?.length) {
          const text: string = getTextWithoutFacets(create.record)
          if (text.trim() === '') {
            return false
          }
        }
        return true
      })
      .filter((create) => {
        // check content first
        let content = create.record.text
        if (create.record?.embed?.external) {
          let external = create.record.embed.external as any
          // 只拼链接标题，描述不参与中文判定
          content += external.title ?? ''
        }

        let matched = regex.test(content)
        if (matched) {
          return true
        }

        // content not match, check langs
        if (!create.record?.langs) {
          return false
        }

        let langs = create.record.langs as Array<string>
        matched = langs.includes('zh') && !langs.includes('ko') && !langs.includes('ja')

        if (!matched) {
          return false
        }

        // detect content, only accept english or unknown
        const lang = detect(content)
        if (lang === 'en' || lang === '') {
          return true
        }

        return false
      })

    if (!postsToCreate.length) return

    let postsToCreates: any = []
    for (let create of postsToCreate) {
      let bot
      try {
        bot = await isBot(create.author, false)
      } catch(error) {
        // ignore when restore error
        continue
      }

      if (bot !== 1) {
        postsToCreates.push(create)
        continue
      }

      // no external
      if (!create.record?.embed?.external) {
        continue
      }

      let external = create.record.embed.external as any
      // 与中文判定口径一致：只看链接标题，不含描述
      const externalContent = external.title ?? ''
      let matched = regex.test(externalContent)
      if (!matched) {
        continue
      }

      let url = new URL(external.uri)
      if (await isNotChineseWebsite(url.hostname)) {
        continue
      }

      postsToCreates.push(create)
    }

    if (!postsToCreates.length) return

    const imageCache = {}

    // skip not good topic
    const selectGoodTopic: boolean[] = []
    for (let post of postsToCreates) {
      let selectPost = true

      // 话题过滤前置：标签 facet 检查 + 富文本计数（便宜检查提前，省去 OCR 等重开销）
      const features = (post.record?.facets ?? [])
        .map(item => item.features)
        .reduce((s, t) => [...s, ...t], [])
      const tags = features
        .filter(item => item.$type === 'app.bsky.richtext.facet#tag')
        .map(item => (item as any).tag)
        .filter(t => typeof t === 'string' && t !== '')

      const banAuthor = async () => {
        let ret = await getBW(post.author)
        ret.bot = 1
        await putBW([ret])
        await removeFromDB(post.author)
      }

      // 标签命中不良标签列表：标记 bot=1 并删除已有帖子
      for (let tag of tags) {
        if (await isNotGoodTag(tag)) {
          selectPost = false
          console.log(`[FirehoseSubscription]bad tag ${tag}, ban ${post.author}`)
          await banAuthor()
          break
        }
      }

      // 单帖 tag facet 数 + link facet 数 + 外部链接数 >= 阈值：视为营销/垃圾帖
      if (selectPost) {
        const linkCount = features.filter(item => item.$type === 'app.bsky.richtext.facet#link').length
        const externalCount = post.record?.embed?.external ? 1 : 0
        if (tags.length + linkCount + externalCount >= SPAM_FACET_COUNT) {
          selectPost = false
          console.log(`[FirehoseSubscription]too many facets(tags ${tags.length} + links ${linkCount} + external ${externalCount}), ban ${post.author}`)
          await banAuthor()
        }
      }

      if (selectPost) {
        const imgUrls = await getPostImgurls(post)
        imageCache[post.uri] = imgUrls
        const topics = await computeTopic(post, imgUrls, this.db)

        if (topics.length) {
          if (await authorPostNotGoodTopic(post.author, topics)) {
            selectPost = false
            let ret = await getBW(post.author)
            ret.bot = 1
            await putBW([ret])
            await removeFromDB(post.author)
          }
        }
      }
      selectGoodTopic.push(selectPost)
    }
    postsToCreates = postsToCreates.filter((_, i) => selectGoodTopic[i])

    if (!postsToCreates.length) return

    // check not good user
    for (let post of postsToCreates) {
      await isNotGoodUser(post.author, true)
    }

    let modImagePosts: any[] = []
    let createPosts: any[] = []
    for(let post of postsToCreates) {
      let imgUrls = imageCache[post.uri]

      if (imgUrls && !post.record?.labels?.length) {
        let a_nsfw = null
        let b_nsfw = null
        let refAuthor = ''
        let [a, b] = imgUrls.split(';')

        if (a) a_nsfw = await isNSFW(post.author, true, post.uri)

          // ref a record
        if (b) {
          let uri = post.record.embed.record.uri || post.record.embed.record.record.uri
          refAuthor = getDid(uri)
          b_nsfw = await isNSFW(refAuthor, true, uri)
        }

        if (a_nsfw === -1 || b_nsfw === -1) {
          modImagePosts.push({
            uri: post.uri,
            cid: post.cid,
            indexedAt: new Date().toISOString(),
            author: post.author,
            refAuthor,
            imgUrls
          })
          continue
        }
      }

      createPosts.push({
        uri: post.uri,
        cid: post.cid,
        author: post.author,
        indexedAt: new Date().toISOString()
      })
    }

    // log info
    console.log(`[FirehoseSubscription]create ${createPosts.length} posts, mod ${modImagePosts.length} posts`)

    if (modImagePosts.length > 0) {
      await this.db
        .insertInto('mod_image_post')
        .values(modImagePosts)
        .onConflict((oc) => oc.doNothing())
        .execute()
    }
    if (createPosts.length > 0) {
      await this.db
        .insertInto('post')
        .values(createPosts)
        .onConflict((oc) => oc.doNothing())
        .execute()
    }
  }
  async handleListItemToDelete(ops: OperationsByType) {
    const removed = ops.listitems.deletes.map(item => getDid(item.uri)).filter(item => item == process.env.ADMIN_DID)
    if (removed.length)
      console.log(`admin remove ${removed.length} list item, not-good user label will emit after sync not db.`)
  }
  async handleListItemToCreate(ops: OperationsByType) {
    const created = ops.listitems.creates.filter(item => item.author == process.env.ADMIN_DID)
    if (created.length) {
      console.log(`admin create ${created.length} list item, not-good user label will emit right now.`)
      // not.db will generate */10 minuts, put delay to sync not.db, make sure the sync will use newer version
      delayToSync.time = new Date(Date.now() + 15 * 60000)
      const notGoodUsers = created.map(item => {return {did: item.record.subject}})
      let db = await getDB('not.db', false, false)
      await db
        .insertInto('not_good_user')
        .values(notGoodUsers)
        .onConflict((oc) => oc.doNothing())
        .execute()

      let labels = notGoodUsers.map(item => {
        return {
          uri: item.did,
          val: 'not-good',
          cts: new Date().toISOString()
        }
      })
      labels = labels.map(item => (signLabel({src: process.env.LABELER_DID, ...item})))
      let events = [{ seq: new Date().getTime(), labels}]
      seq.emit('events', events)
    }
  }
  async handleEvent(evt: RepoEvent) {
    if (!isCommit(evt)) return
    /////////////////////////////////////////////////////////////////

    if (this.queue.size >= this.maxSize) {
      console.warn(`[queue] skip ${evt.seq}, current size: ${this.queue.size} pending: ${this.queue.pending}`)
      return
    }

    return this.queue.add(async () => {
      const ops = await getOpsByType(evt)
      await this.handleListItemToDelete(ops)
      await this.handleListItemToCreate(ops)
      await this.handlePostToDelete(ops)
      await this.handlePostToCreate(ops)

      // update stored cursor every 20 events or so
      if (evt.seq % 20 === 0) {
        await this.updateCursor(evt.seq)
      }
    })
  }
}
