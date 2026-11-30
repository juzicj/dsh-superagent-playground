/**
 * 给她一个能查东西的脚本。
 * 用法: node 查一下.mjs "关键词"
 * 输出: 前 6 条结果的标题 + 链接 + 摘要
 *
 * 为什么用脚本而不是给她装 web_search：
 * headless profile 里没捆 web 工具，改 profile 风险大；pwsh 是她现成的能力，接这里最省事。
 */
const q = process.argv.slice(2).join(' ').trim()
if (q === '') {
  console.log('用法: node 查一下.mjs "你要查的东西"')
  process.exit(1)
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

async function bing(query) {
  const url = 'https://cn.bing.com/search?q=' + encodeURIComponent(query) + '&setlang=zh-CN'
  const res = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(15000) })
  const html = await res.text()
  const out = []
  // 每条结果长这样：<li class="b_algo"><h2><a href="...">标题</a></h2>...<p>摘要</p>
  const blocks = html.split('<li class="b_algo"').slice(1)
  for (const block of blocks) {
    const link = block.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"/)
    if (!link) continue
    const title = block.match(/<h2[^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>/)
    const snippet = block.match(/<p[^>]*>([\s\S]*?)<\/p>/)
    const clean = s => String(s || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim()
    out.push({
      title: clean(title?.[1]),
      url: link[1],
      snippet: clean(snippet?.[1]).slice(0, 160),
    })
    if (out.length >= 6) break
  }
  return out
}

try {
  const items = await bing(q)
  if (items.length === 0) {
    console.log('没搜到东西。可以换个说法再试。')
    process.exit(0)
  }
  console.log(`「${q}」搜到 ${items.length} 条：`)
  items.forEach((it, i) => {
    console.log(`\n${i + 1}. ${it.title}`)
    if (it.snippet) console.log(`   ${it.snippet}`)
    console.log(`   ${it.url}`)
  })
} catch (error) {
  console.log('查不动：' + error.message)
  console.log('（网络不通或者被拦了，别瞎编答案，跟他说查不了）')
  process.exit(1)
}
