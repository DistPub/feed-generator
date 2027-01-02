import http from 'http'
import events from 'events'
import fs from 'fs'
import path from 'path'
import express from 'express'
import { DidResolver, MemoryCache } from '@atproto/identity'
import { createServer } from './lexicon'
import feedGeneration from './methods/feed-generation'
import feedInteraction from './methods/feed-interaction'
import describeGenerator from './methods/describe-generator'
import modImagePost from './methods/mod-image-post'
import topicTrending from './methods/topic'
import labeler, { http_server } from './methods/labeler'
import { createDb, Database, migrateToLatest } from './db'
import { FirehoseSubscription } from './subscription'
import { AppContext, Config } from './config'
import wellKnown from './well-known'
import { initDBPool, deleteDB, syncDBFile, checkTalkTooMUchPeopleIsBot, storage } from './dbpool'
import { loggerMiddleware } from './logger'
import { Sentry } from './sentry'
import { updateJieBaDict } from './topic'
import { updateDirtyWords } from './dirtywords'
import { updateSystemBoard } from './board'

export async function syncData(db: Database) {
  await syncDBFile()
  await updateJieBaDict()
  await updateDirtyWords()
  await updateSystemBoard()
}

// 健康监测：GET /xrpc/_health
function healthRoute(): express.RequestHandler {
  let version = '0.0.0'
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'),
    )
    version = pkg.version ?? version
  } catch {
    // 读取失败不影响健康检查本身
  }
  return (_req, res) => {
    res.status(200).json({ version })
  }
}

export class FeedGenerator {
  public app: express.Application
  public server?: http.Server
  public db: Database
  public firehose: FirehoseSubscription
  public cfg: Config

  constructor(
    app: express.Application,
    db: Database,
    firehose: FirehoseSubscription,
    cfg: Config,
  ) {
    this.app = app
    this.db = db
    this.firehose = firehose
    this.cfg = cfg
  }

  static create(cfg: Config) {
    const app = express()
    app.use(loggerMiddleware)
    const db = createDb(process.env.DB_HOME + cfg.sqliteLocation)
    storage.main = db
    const firehose = new FirehoseSubscription(db, cfg.subscriptionEndpoint)

    const didCache = new MemoryCache()
    const didResolver = new DidResolver({
      timeout: 3*60000,
      plcUrl: process.env.PLC_URL,
      didCache,
    })

    const server = createServer({
      validateResponse: true,
      payload: {
        jsonLimit: 100 * 1024, // 100kb
        textLimit: 100 * 1024, // 100kb
        blobLimit: 5 * 1024 * 1024, // 5mb
      },
      // 未实现的 xrpc 方法统一返回 404，避免默认 catchall 产生 501 + "Error: null" 日志
      catchall: (req, res) => {
        res.status(404).json({
          error: 'XRPCMethodNotFound',
          message: `Method not found: ${req.params?.methodId ?? 'unknown'}`,
        })
      },
    })
    const ctx: AppContext = {
      db,
      didResolver,
      cfg,
    }
    feedGeneration(server, ctx)
    feedInteraction(server, ctx)
    describeGenerator(server, ctx)
    modImagePost(server, ctx)
    topicTrending(server, ctx)
    labeler(server, ctx)
    // 健康检查路由必须挂在 xrpc router 之前，否则会被 catchall 拦截
    app.get('/xrpc/_health', healthRoute())
    app.use(server.xrpc.router)
    app.use(wellKnown(ctx))
    // Sentry Express 错误处理中间件，必须注册在所有路由之后
    Sentry.setupExpressErrorHandler(app)
    return new FeedGenerator(app, db, firehose, cfg)
  }

  setupDBMantainInterval() {
    setInterval(async () => {
      await this.db
        .deleteFrom('post')
        .where('indexedAt', '<=', new Date(Date.now() - 12 * 60 * 60000).toISOString())
        .execute()
      await this.db
        .deleteFrom('mod_image_post')
        .where('indexedAt', '<=', new Date(Date.now() - 12 * 60 * 60000).toISOString())
        .execute()
      await this.db
        .deleteFrom('topic')
        .where('time', '<=', Date.now() - 12 * 60 * 60000)
        .execute()
      await checkTalkTooMUchPeopleIsBot(this.db)
      await syncData(this.db)
    }, 60*60000)
    setInterval(async () => {
      await deleteDB()
    }, 24*60*60000)
  }

  async start(): Promise<http.Server> {
    await deleteDB()
    await initDBPool()
    await syncData(this.db)
    await migrateToLatest(this.db)
    this.firehose.run(this.cfg.subscriptionReconnectDelay)
    this.server = this.app.listen(this.cfg.port, this.cfg.listenhost)
    http_server['express'] = this.server
    await events.once(this.server, 'listening')
    this.setupDBMantainInterval()
    return this.server
  }
}

export default FeedGenerator
