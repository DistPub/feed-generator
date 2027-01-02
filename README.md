### feed数据源过滤

1. 回复，转发，引用没有发表text和media就是纯引用相当于转发，过滤掉
2. 帖子带 facets（link/mention/tag）时，正文去掉所有 facet 覆盖区间后为空或空白，过滤掉
3. 中文内容（白名单式判定：必须含汉语字符，其余仅允许字母数字标点符号空白和常见 emoji，以及通行字符：全角字母数字、注音、圈号数字、零宽字符，日语韩语字符一律拒绝），判定范围是正文加外链标题（不含链接描述），未知内容语言则检测：langs 含 zh 且不含 ja/ko，再对正文加外链标题的整体做语种检测
4. 当作者是机器人，post不包含external，过滤掉
5. 当作者是机器人，post包含external链接，判断链接标题（不含描述，与第3条口径一致）是否中文内容，不是过滤掉，是再判断hostname，非中国国别域名过滤掉，是再判断社区类网站或非中国网站，过滤掉
6. 当post不包含图片，入post库
7. 当post包含图片（可能来自于引用，含 app.bsky.embed.images 与 app.bsky.embed.gallery 图库嵌入，图库字段为 items），且post自身没有标记，进入nsfw复核流程
8. 帖子带标签facet（tag），标签内容命中不良标签列表（not.db 的 not_good_tag 表，随 not.db 定时同步，列表存不带#的小写裸标签；比较时归一化：去首尾# + 转小写，兼容双井号标签和 #xx# 风格；标签提取与归一化同时兼容半角 # 与全角 ＃，防连写全角标签绕过），标记bot=1并删除该作者已有帖子
9. 单帖 tag facet 数 + link facet 数 + 外部链接数（自身 embed.external，引用帖内层不计）大于等于 5，视为营销/垃圾帖，标记bot=1并删除该作者已有帖子（阈值 SPAM_FACET_COUNT 常量可调）
10. 赃字过滤：正文 + 外链标题（不含描述，与第3条口径一致）命中赃字表则丢弃该帖，不标记作者。赃字表在 pastebin 维护，一行一项（空行与 # 注释行忽略），由环境变量 `DIRTY_WORD_URL` 指向，每小时随定时任务同步（与分词表同模式）；匹配前两侧统一归一化（去零宽字符 + 小写 + 繁转简，复用话题链路转换器），表用简体维护即可，繁体改写与零宽字符插入无法绕过；同步失败或列表为空时保留上一次列表，未配置环境变量则跳过检查

### 定时任务

1. 每隔1h删除post库，mod库12h前的内容
2. 每个1h同步not.db，新增的和删掉的都emit一下
3. 每天执行1次，删除bw{today-7}.db

#### 内容检测规则

1. regex `/^(?=.*\p{Script=Han})[\p{Script=Han}a-zA-Z0-9\p{P}\p{S}\p{Z}\s\p{Extended_Pictographic}\u200D\uFE0E\uFE0F\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u20E3]*$/su`（白名单式：含汉字，且所有字符都在白名单内；`s` 标志使 Han 前瞻跨行）

#### 机器人判定规则

0. 查黑白名单bot，不在名单中则往下执行
1. get `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=did%3Aplc%3Ammbknffnysobiitlszjovm3w&filter=posts_no_replies&includePins=false&limit=30`
2. 获取到最近30条post
3. a=最远创建时间
4. b=最近创建时间
5. 计算平均间隔时间（单位：小时）=(b-a)/30/1000/60/60
6. 如果平均间隔时间小于1，判断为机器人，否则继续
7. 如果post携带外部链接（facet或external）占比超过80%，判断为机器人
8. 不满足上面两条则为正常人
7. 将判断结果存到bw{today}.db

### 黑白名单

包含对作者的分类信息，schema如下

|did|bot|nsfw|
|---|---|----|
|did:plc:xx|1|0|

>1=black 0=white -1=unkonwn

0. 查bw{today}.db，有结果则返回
1. 继续查bw{today-1}.db/.../bw{today-6}.db共6个sqlite文件
2. 有结果，将结果存到bw{today}.db，返回结果

>标签结果缓存7天，刷新post则重新计算缓存时间，确保至少7天内只计算一次

### 社区类网站或非中国网站判断

此类网站无法判定数据来源或数据来源于外国人

3. 检查not.db中非中国网站名单，有结果过滤
4. 其他情况则不是

> not.db由gh actions生成, 非中国网站名单在pastbin维护

### nsfw复核流程

0. 查黑白名单nsfw缓存
1. 在黑白名单中（老用户），是nsfw直接入post库结束
2. 在黑白名单中（老用户），是not-nsfw，查官方mod标签机，存在色情修改为nsfw，否则使用缓存的not-nsfw，入post库结束
3. 不在名单中（复活用户或新用户）则往下执行
4. 查官方mod标签机，有标记则为黑，存到bw{today}.db，入post库结束
5. 没有标记入mod库，由gh actions审核
6. 审核结果黑存到bw{today}.db，白查看最近30条post，不到这个量存-1未知，到了才存白0到bw{today}.db
8. 从mod库复制数据到post库，然后删除mod库中数据

### labeler服务

基于 not.db bw{time}.db 对外发布标记

1. 噪声用户 (由@smitechow.com提供列表【不科学，不合法，不主流】，gh actions更新到not.db)
2. 机器人 (由feed流实时生成【发言频率间隔<1h】，存储在bw{time}.db)
3. 不是机器人 (由feed流实时生成【发言频率间隔>=1h】，存储在bw{time}.db)
3. NSFW群体 (由feed流实时生成【发表过nsfw图片】，存储在bw{time}.db)
3. 不是NSFW群体 (由feed流实时生成【发表过normal图片】，存储在bw{time}.db)

默认提供纯净版，即噪声用户，NSFW群体隐藏，机器人警告，不是机器人，不是NSFW群体忽略

#### report流程

1. 允许用户报告机器人和nsfw群体
2. 报告机器人则走`机器人判定规则`，按照不在名单中执行
3. 报告nsfw群体则走`nsfw复核流程`，按照不在名单中执行
4. 报告噪声用户，同步not.db，再检测

>报告nsfw群体必须指定具体post，符合有图片的情况，存在另外一张表中
