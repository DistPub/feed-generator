// 赃字过滤：从环境变量 DIRTY_WORD_URL 指向的 pastebin 列表加载，一行一项，
// 每小时随 syncData 定时同步（与分词表 updateJieBaDict 同模式）。
// 命中处理：仅丢弃该帖，不标记作者（与不良标签等规则不同，不做 bot=1 封禁）。
// 判定范围：正文 + 外链标题（不含描述），与中文判定口径一致。
// 匹配方式：两侧统一归一化（去零宽字符 + 小写 + 繁转简，复用话题链路的
// opencc tw→cn 转换器），堵住繁体改写与赃字中插零宽字符两条绕过路径，
// 赃字表用简体维护即可，表内条目同步时也做归一化，混入繁体/大写同样生效。

import { converter } from './topic'

let dirtyWords: string[] = []

// 归一化：去零宽字符（含 ZWSP/ZWNJ/ZWJ/BOM）+ 转小写 + 繁转简
function normalize(text: string): string {
    return converter(text.replace(/[\u200B\u200C\u200D\uFEFF]/g, '').toLowerCase())
}

// 解析赃字表文本：一行一项，trim 后忽略空行与 # 开头的注释行，
// 条目同步归一化（去零宽/小写/繁转简），与待检文本同口径
function parseDirtyWords(text: string): string[] {
    return text
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line !== '' && !line.startsWith('#'))
        .map(normalize)
        .filter(word => word !== '')
}

export async function updateDirtyWords() {
    const url = process.env.DIRTY_WORD_URL
    if (!url) return
    try {
        const res = await fetch(url)
        if (!res.ok) {
            console.error(`update dirty words failed, status ${res.status}, keep ${dirtyWords.length} items`)
            return
        }
        const words = parseDirtyWords(await res.text())
        // fetch 成功但解析结果为空：视为异常内容（如 pastebin 页面异常），
        // 保留旧列表，避免一次列表异常等于赃字过滤全线放开。
        // 如确需清空列表，可在列表中留一条不会命中的占位项或重启服务。
        if (!words.length) {
            console.error(`update dirty words got empty list, keep ${dirtyWords.length} items`)
            return
        }
        dirtyWords = words
        console.log(`update dirty words ok, ${words.length} items`)
    } catch (error) {
        console.error(`update dirty words error, keep ${dirtyWords.length} items`, error)
    }
}

// 命中任一赃字返回 true；未配置列表或列表为空时恒为 false（不影响部署）
export function hasDirtyWord(text: string | undefined | null): boolean {
    if (!text || !dirtyWords.length) return false
    const normalized = normalize(text)
    return dirtyWords.some(word => normalized.includes(word))
}
