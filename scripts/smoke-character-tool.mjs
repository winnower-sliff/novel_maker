// 人物工具统一解析 + 人设删键/回执回显验证：id/本名/别称都认、共用别称指代不明、delete 删键、回显键值——直调 execTool
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execTool } from '../dist/main/agent/tools.js'
import { closeDb, getDb } from '../dist/main/db.js'
import * as store from '../dist/main/store.js'
import { removeTempDir } from './temp-dir.mjs'

process.env.NM_DATA_DIR = mkdtempSync(join(tmpdir(), 'nm-character-tool-smoke-'))
getDb()
let failed = 0
const ok = (name, cond) => {
  console.log(`  ${cond ? '✓' : '✗'} ${name}`)
  if (!cond) failed++
}

try {
  const book = store.createBook({ title: '人物工具冒烟之书' })
  const line = store.getLine(book.activeLineId)
  const feilin = store.saveCharacter({
    lineId: line.id,
    name: '菲林',
    role: '主角',
    data: { 种族: '人类', 外貌: '黑发', 旧关系: '已废弃的旧设定' }
  })
  const meilu = store.saveCharacter({ lineId: line.id, name: '梅露', role: '同伴' })
  // 两人共用别称「小家伙」，另一个独有别称给梅露
  store.appendCharacterAliases([
    { characterId: feilin.id, alias: '小家伙' },
    { characterId: meilu.id, alias: '小家伙' },
    { characterId: meilu.id, alias: '团子' }
  ])

  // ── A. resolveCharacter：id / 本名 / 独有别称 / 共用别称 ──
  const r1 = await execTool(
    'update_character_data',
    { id: '菲林', merge: { 外貌: '银发' } },
    { bookId: book.id }
  )
  ok('写工具 id 字段传本名（线上 12-28 实锤场景）', r1.ok && r1.summary.includes('菲林'))
  ok('回执回显合并后的键值', r1.data.includes('「外貌」= "银发"'))
  ok('回执列出现有人设键', r1.data.includes('现有人设键') && r1.data.includes('种族'))
  ok('库里真改了', store.getCharacter(feilin.id).data.外貌 === '银发')

  const r2 = await execTool(
    'update_character_data',
    { id: '团子', merge: { 体型: '小团' } },
    { bookId: book.id }
  )
  ok('id 字段传独有别称 → 梅露', r2.ok && r2.summary.includes('梅露'))
  ok('别称改的是本体的 data', store.getCharacter(meilu.id).data.体型 === '小团')

  const r3 = await execTool(
    'update_character_data',
    { id: '小家伙', merge: { x: 1 } },
    { bookId: book.id }
  )
  ok(
    '共用别称回「指代不明」并点名两人',
    !r3.ok &&
      r3.summary.includes('指代不明') &&
      r3.data.includes('菲林') &&
      r3.data.includes('梅露')
  )

  const r4 = await execTool(
    'update_character_data',
    { id: feilin.id, merge: { 种族: '半精灵' } },
    { bookId: book.id }
  )
  ok('id 字段传 UUID 照常', r4.ok && store.getCharacter(feilin.id).data.种族 === '半精灵')

  const r5 = await execTool(
    'update_character_data',
    { id: '不存在的人', merge: { x: 1 } },
    { bookId: book.id }
  )
  ok('不存在的引用明确拒绝', !r5.ok && r5.data.includes('不存在'))

  const r6 = await execTool('update_character_data', { id: '菲林' }, { bookId: book.id })
  ok('merge/delete 都没传拒', !r6.ok && r6.data.includes('至少传一个'))

  // ── B. delete 删键 ──
  const r7 = await execTool(
    'update_character_data',
    { id: '菲林', delete: ['旧关系'] },
    { bookId: book.id }
  )
  ok('delete 删掉顶层键', r7.ok && !('旧关系' in store.getCharacter(feilin.id).data))
  ok('回执列出已删键', r7.data.includes('已删人设键：旧关系'))

  const r8 = await execTool(
    'update_character_data',
    { id: '菲林', delete: ['根本不存在的键'] },
    { bookId: book.id }
  )
  ok('删不存在的键静默过（回执空删）', r8.ok && r8.data.includes('已删人设键：(无)'))

  const r9 = await execTool(
    'update_character_data',
    { id: '菲林', merge: { 口癖: '啧' }, delete: ['外貌'] },
    { bookId: book.id }
  )
  ok(
    'merge+delete 同传都生效',
    r9.ok &&
      store.getCharacter(feilin.id).data.口癖 === '啧' &&
      !('外貌' in store.getCharacter(feilin.id).data)
  )

  // ── C. 其余写工具同口径 ──
  const r10 = await execTool(
    'patch_character_state',
    { characterId: '菲林', patch: { mood: '烦躁' } },
    { bookId: book.id }
  )
  ok(
    'patch_character_state 的 characterId 传本名',
    r10.ok && store.getCharacter(feilin.id).state.mood === '烦躁'
  )

  const r11 = await execTool(
    'update_character_tags',
    { id: '菲林', add: ['主角'] },
    { bookId: book.id }
  )
  ok(
    'update_character_tags 的 id 传本名',
    r11.ok && store.getCharacter(feilin.id).tags.includes('主角')
  )

  const r12 = await execTool(
    'save_character',
    { id: '菲林', role: '主角（外乡人）' },
    { bookId: book.id }
  )
  ok(
    'save_character 改路径的 id 传本名',
    r12.ok && store.getCharacter(feilin.id).role.includes('外乡人')
  )
  ok('改元信息没碰 data', store.getCharacter(feilin.id).data.种族 === '半精灵')

  const r13 = await execTool(
    'save_character',
    { id: '小家伙', role: '改名测试' },
    { bookId: book.id }
  )
  ok('save_character 共用别称也回指代不明', !r13.ok && r13.summary.includes('指代不明'))

  const r14 = await execTool('get_character', { characterId: '菲林' }, { bookId: book.id })
  ok('get_character 的 characterId 传本名', r14.ok && r14.data.includes('半精灵'))

  const r15 = await execTool('get_character', { name: '团子' }, { bookId: book.id })
  ok('get_character 原 name 参数兜底保留', r15.ok && r15.data.includes('小团'))

  // 工具入参都在 input_schema.properties 里（坑 20：孤儿键真实模型看不见）
  const { toolDefs } = await import('../dist/main/agent/tools.js')
  const defs = toolDefs()
  const upd = defs.find((d) => d.name === 'update_character_data')
  ok(
    'update_character_data 声明了 id/merge/delete 三参',
    ['id', 'merge', 'delete'].every((k) => k in upd.input_schema.properties)
  )
  const required = upd.input_schema.required ?? []
  ok('required 放宽为只必传 id', required.length === 1 && required[0] === 'id')
  const patchDef = defs.find((d) => d.name === 'patch_character_state')
  ok('patch_character_state 描述不再说「优先用 id」', !JSON.stringify(patchDef).includes('优先用'))
} finally {
  // 本进程开着的 sqlite 句柄不关，目录删不掉
  closeDb()
  await removeTempDir(process.env.NM_DATA_DIR)
}
console.log(`\n[人物工具冒烟] ${failed ? `失败 ×${failed}` : '全部通过'}`)
process.exitCode = failed ? 1 : 0
