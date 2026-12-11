/**
 * 演示书种子：往书库（~/.dsh-book）写入 4 本 EPUB + 1 本 TXT，
 * 让书房面板有内容可看。内容是公开简介 + 占位章节（标注「示例」），
 * 用于体验阅读器效果，不是正版全文。
 * 运行：node test/seed-demo-books.mjs
 */

import { zipSync, strToU8 } from 'fflate';
import { addBook, updateBook, saveFile, dataDir } from '../lib/host/store.js';

const DIR = dataDir(process.env.DSH_BOOK_DIR ? { dataDir: process.env.DSH_BOOK_DIR } : {});

function epub({ title, author, lang, chapters }) {
  const files = {
    'mimetype': strToU8('application/epub+zip'),
    'META-INF/container.xml': strToU8(
      '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ),
    'OEBPS/content.opf': strToU8(`<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>${title}</dc:title><dc:creator>${author}</dc:creator><dc:language>${lang}</dc:language>
  </metadata>
  <manifest>
    ${chapters.map((c, i) => `<item id="c${i + 1}" href="ch${i + 1}.xhtml" media-type="application/xhtml+xml"/>`).join('\n    ')}
  </manifest>
  <spine>${chapters.map((_, i) => `<itemref idref="c${i + 1}"/>`).join('')}</spine>
</package>`),
  };
  chapters.forEach((c, i) => {
    files[`OEBPS/ch${i + 1}.xhtml`] = strToU8(`<?xml version="1.0"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${c.label}</title></head>
<body><h1>${c.label}</h1>${c.paras.map((p) => `<p>${p}</p>`).join('')}</body></html>`);
  });
  return Buffer.from(zipSync(files));
}

const BOOKS = [
  {
    title: 'Atomic Habits', titleZh: '原子习惯', author: 'James Clear', format: 'epub', lang: 'en',
    chapters: [
      { label: 'The Fundamentals', paras: ['（示例内容）Habits are the compound interest of self-improvement. Small changes, repeated daily, produce remarkable results over time.', 'Success is the product of daily habits—not once-in-a-lifetime transformations.'] },
      { label: 'Make It Obvious', paras: ['（示例内容）The four laws of behavior change: make it obvious, attractive, easy, and satisfying.', 'Your environment shapes your habits more than your willpower ever will.'] },
      { label: 'Make It Attractive', paras: ['（示例内容）Temptation bundling links an action you want to do with an action you need to do.', 'Every habit is driven by a craving for the reward it promises.'] },
    ],
  },
  {
    title: 'The Lean Startup', titleZh: '精益创业', author: 'Eric Ries', format: 'epub', lang: 'en',
    chapters: [
      { label: 'Vision', paras: ['（示例内容）Startups are not smaller versions of large companies; they are organizations designed to search for a repeatable and scalable business model.', 'The lean startup methodology turns this search into a disciplined process.'] },
      { label: 'Steer', paras: ['（示例内容）Build-Measure-Learn: turn ideas into products, measure customer response, and learn whether to pivot or persevere.', 'Validated learning is the unit of progress for a startup.'] },
      { label: 'Accelerate', paras: ['（示例内容）Sustainable growth depends on the engine of growth you choose: the sticky, viral, or paid engine.', 'Innovation accounting holds startups accountable for learning, not just execution.'] },
    ],
  },
  {
    title: 'Thinking, Fast and Slow', titleZh: '思考，快与慢', author: 'Daniel Kahneman', format: 'epub', lang: 'en',
    chapters: [
      { label: 'Two Systems', paras: ['（示例内容）System 1 operates automatically and quickly, with little effort and no sense of voluntary control. System 2 allocates attention to effortful mental activities.', 'Most of what we think and do originates in System 1.'] },
      { label: 'Attention and Effort', paras: ['（示例内容）The often-used phrase "pay attention" is apt: you dispose of a limited budget of attention that you can allocate to activities.', 'Cognitive strain depletes the resources System 2 needs.'] },
      { label: 'Overconfidence', paras: ['（示例内容）The confidence that individuals have in their beliefs depends mostly on the quality of the story they can tell about what they see.', 'Hindsight is the enemy of honest forecasting.'] },
    ],
  },
  {
    title: '三体', titleZh: '', author: '刘慈欣', format: 'epub', lang: 'zh',
    chapters: [
      { label: '科学边界', paras: ['（示例内容）汪淼的眼前出现了一组倒计时，它仿佛悬浮在宇宙的背景上，无论他看向哪里，数字都在那里。', '三体文明的存在，让人类第一次意识到宇宙并不是我们想象的那样寂静。'] },
      { label: '射手与农场主', paras: ['（示例内容）射手假说：射手在靶子上每隔十厘米打一个洞，靶子上的生物认为宇宙的规律就是每隔十厘米有一个洞。', '农场主假说：农场主每天给火鸡喂食，火鸡中的科学家宣布宇宙的规律是每天早上十一点有食物。'] },
      { label: '红岸基地', paras: ['（示例内容）红岸基地向宇宙发出的信号，跨越四光年到达了三体世界。', '黑暗森林法则在文明的碰撞中逐渐显现。'] },
    ],
  },
  {
    title: 'Shape Up 阅读笔记', titleZh: '', author: 'Basecamp', format: 'txt', lang: 'zh',
    text: '（示例内容）Shape Up: Stop Running in Circles and Ship Work that Matters\n\n核心方法：\n1. 固定 6 周为一个周期，不滚动排期\n2. 先写 pitch（提案）：问题、方案、吸引力、风险\n3. Appetite 决定投入上限，而不是估算\n4. 把大的想法切成小批次（bet size）\n5. 周期内不换方案，宁可砍范围\n6. 演示日（demo day）让团队展示真实结果\n\n适合：产品团队在"做得多"和"做得对"之间找到节奏。',
  },
];

for (const b of BOOKS) {
  const { book, created } = await addBook(DIR, {
    title: b.title,
    titleZh: b.titleZh || '',
    author: b.author,
    source: 'local',
    note: '演示书（示例内容）',
  });
  let buf, filename, format = b.format;
  if (b.format === 'txt') {
    buf = Buffer.from(b.text, 'utf-8');
    filename = `${b.title}.txt`;
  } else {
    buf = epub(b);
    filename = `${b.title}.epub`;
  }
  const rel = await saveFile(DIR, book.id, filename, buf);
  await updateBook(DIR, book.id, {
    status: 'downloaded',
    format,
    path: rel,
    size: buf.length,
  });
  console.log(`📖 ${b.title}${b.titleZh ? `（${b.titleZh}）` : ''} — ${b.author} [${format}, ${(buf.length / 1024).toFixed(1)} KB] ${created ? '新增' : '已存在'} (${book.id})`);
}
console.log('\n完成：书库已写入演示书。');
