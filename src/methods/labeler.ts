import { Server } from '../lexicon'
import { AppContext } from '../config'
import { getBW, isNotGoodUser, computeBot, isNSFW, signLabel, bufferBanTopic } from '../bw'
import { validateAuth } from '../auth'
import { computeTopic, getPostImgurls } from '../subscription'
import { Outbox } from './outbox'
import { seq, getPostByUri, getDid } from '../config'
import { InvalidRequestError } from '@atproto/xrpc-server'
import { syncData } from '../server'
import { storage } from '../dbpool'
import { PRIORITY_NORMAL } from '../board'

export const http_server = {'express': <any>null}
export const commandRestart = () => {
  console.log('force close server after 60 seconds')
  setTimeout(() => {process.exit(1)}, 60000)

  // try graceful
  http_server['express'].close((err) => {
    if (err) {
        console.error('Error closing server:', err);
    } else {
        console.log('Server successfully closed.');
    }
    process.exit(err ? 1 : 0)
  })
}

function isAdmin(did: string | undefined) {
  return did === 'did:web:smite.hukoubook.com'
}

function isOhterReason(reasonType: string) {
  return [
    'com.atproto.moderation.defs#reasonOther', // old version app
    'tools.ozone.report.defs#reasonOther',
  ].includes(reasonType)
}

function isViolationReason(reasonType: string) {
  return [
    'com.atproto.moderation.defs#reasonViolation', // old version app
    'tools.ozone.report.defs#reasonRuleOther',
    'tools.ozone.report.defs#reasonRuleProhibitedSales',
    'tools.ozone.report.defs#reasonRuleSiteSecurity'
  ].includes(reasonType)
}

function isSexualReason(reasonType: string) {
  return [
    'com.atproto.moderation.defs#reasonSexual', // old version app
    'tools.ozone.report.defs#reasonSexualUnlabeled',
    'tools.ozone.report.defs#reasonSexualAbuseContent',
    'tools.ozone.report.defs#reasonSexualNCII',
    'tools.ozone.report.defs#reasonSexualDeepfake',
    'tools.ozone.report.defs#reasonSexualAnimal',
    'tools.ozone.report.defs#reasonSexualOther'
  ].includes(reasonType)
}

export default function (server: Server, ctx: AppContext) {
  server.com.atproto.label.queryLabels(async ({ req, params }) => {
    console.log(`[queryLabels]${JSON.stringify(req.headers)}`)
    const { uriPatterns, sources, limit, cursor } = params
    let labels: any = []
    for (let uri of uriPatterns) {
      let did: string
      try {
        did = getDid(uri)
      } catch (error) {
        throw new InvalidRequestError(`unsupported uriPattern: ${uri}`)
      }
      let ret = await getBW(did)
      if (ret.bot !== -1) {
        labels.push({
          src: process.env.LABELER_DID,
          uri: did,
          val: ret.bot === 1 ? 'bot' : 'not-bot',
          cts: new Date().toISOString()
        })
      }
      if (ret.nsfw !== -1) {
        labels.push({
          src: process.env.LABELER_DID,
          uri: did,
          val: ret.nsfw === 1 ? 'nsfw' : 'not-nsfw',
          cts: new Date().toISOString()
        })
      }
      let not_good = await isNotGoodUser(did)
      if (not_good) {
        labels.push({
          src: process.env.LABELER_DID,
          uri: did,
          val: 'not-good',
          cts: new Date().toISOString()
        })
      }
    }

    return {
      encoding: 'application/json',
      body: {
        labels: labels.map(item => signLabel(item)),
      },
    }
  })

  server.com.atproto.label.subscribeLabels(async function* ({ req, signal }) {
    console.log(`[subscribeLabels]${JSON.stringify(req.headers)}`)
    const outbox = new Outbox(seq)
    for await (const evt of outbox.events(req.headers['cf-connecting-ip'] as string, signal)) {
      yield { $type: '#labels', ...evt }
    }
  })

  server.com.atproto.moderation.createReport(async ({ req, input }) => {
    console.log(`[createReport]${JSON.stringify(req.headers)}`)
    let labeler_did: any = process.env.LABELER_DID
    let requester: any = undefined
    try {
      requester = await validateAuth(req, labeler_did, ctx.didResolver)
    } catch(error) {
      console.error(`validate auth error: ${error}`)
    }
    const { reasonType, reason } = input.body
    console.log(`${requester} report ${reasonType} with ${reason}`)
    const subject = input.body.subject as any
    let { did, uri, cid } = subject
    let ret = 100


    if (isOhterReason(reasonType) && reason === 'bot') {
      // bot
      let target: string
      try {
        target = getDid(did || uri)
      } catch (error) {
        throw new InvalidRequestError(`unsupported subject: ${did || uri}`)
      }
      ret = await computeBot(target)
      console.log(`report bot did: ${target} ret: ${ret}`)
    }

    else if (isAdmin(requester) && isViolationReason(reasonType)) {
      await ctx.db
        .deleteFrom('post')
        .where('post.uri', '=', uri)
        .execute()
    }
    else if (isAdmin(requester) && isOhterReason(reasonType) && reason === 'command:restart') {
      commandRestart()
    }
    else if (isAdmin(requester) && isOhterReason(reasonType) && reason === 'command:topic') {
      if (!uri || uri.indexOf('app.bsky.feed.post') === -1) {
        console.log(`compute topic should from a app.bsky.feed.post record`)
      } else {
        console.log(`compute topic uri: ${uri} cid: ${cid}`)
        let post = await getPostByUri(uri)
        if (post) {
          let imgUrls = await getPostImgurls(post, false, false)
          await computeTopic(post, imgUrls, ctx.db)
        }
      }
    }
    else if (isAdmin(requester) && isOhterReason(reasonType) && reason === 'command:topic-buffer-ban') {
      if (!uri || uri.indexOf('app.bsky.feed.post') === -1) {
        console.log(`topic buffer ban should from a app.bsky.feed.post record`)
      } else {
        console.log(`topic buffer ban uri: ${uri} cid: ${cid}`)
        await bufferBanTopic(uri, ctx.db)
      }
    }
    else if (isAdmin(requester) && isOhterReason(reasonType) && reason === 'command:sync') {
      await syncData(ctx.db)
    }
    else if (isAdmin(requester) && isOhterReason(reasonType) && reason === 'command:pin-feed') {
      if (!uri || uri.indexOf('app.bsky.feed.post') === -1) {
        console.log(`pin feed should from a app.bsky.feed.post record`)
      } else {
        const expire = new Date()
        expire.setHours(expire.getHours() + 12)
        console.log(`pin feed uri: ${uri} expire: ${expire}`)
        storage.systemBoard.push({
          id: `admin-${new Date().toISOString()}`,
          uri,
          expire,
          target: ['*', `!${getDid(uri)}`],
          priority: PRIORITY_NORMAL
        })
      }
    }
    else if (isAdmin(requester) && isOhterReason(reasonType) && reason === 'command:unpin-feed') {
      if (!uri || uri.indexOf('app.bsky.feed.post') === -1) {
        console.log(`unpin feed should from a app.bsky.feed.post record`)
      } else {
        console.log(`unpin feed uri: ${uri}`)
        storage.systemBoard = storage.systemBoard.filter(item => item.uri !== uri)
      }
    }

    else if (isSexualReason(reasonType) || (isOhterReason(reasonType) && reason === 'nsfw')) {
      // nsfw
      if (!uri || uri.indexOf('app.bsky.feed.post') === -1) {
        console.log(`report nsfw should from a app.bsky.feed.post record`)
      } else {
        console.log(`report nsfw uri: ${uri} cid: ${cid}`)
        let post = await getPostByUri(uri)

        if (post) {
          let imgUrls = await getPostImgurls(post, false, false)

          if (imgUrls && !post.record?.labels?.length) {
            ret = await isNSFW(post.author, false, post.uri)

            if (ret === -1) {
              let rows = [{
                uri: post.uri,
                cid: post.cid,
                indexedAt: new Date().toISOString(),
                author: post.author,
                imgUrls
              }]

              await ctx.db
              .insertInto('report_image_post')
              .values(rows)
              .onConflict((oc) => oc.doNothing())
              .execute()
              console.log(`save to report db`)
            }
          } else {
            console.log(`no img found or record already labeled`)
          }
        }
      }
    }

    const body = {
      "id": ret,
      "reasonType": reasonType,
      "subject": subject,
      "reportedBy": requester || 'did:web:undefined.com',
      "createdAt": new Date().toISOString()
    }
    return {
      encoding: 'application/json',
      body,
    }
  })
}
