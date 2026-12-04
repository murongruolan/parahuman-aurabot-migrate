// 面板：状态 + 手动备份/恢复 + 保留份数提示
const { useState, useEffect } = React

return function Panel({ settings, save, toast }) {
  const [status, setStatus] = useState(null)
  const [busy, setBusy] = useState(false)

  const load = async () => {
    try { const r = await call('/status'); if (r && r.ok) setStatus(r) } catch (e) { toast?.('读取状态失败：' + e.message) }
  }
  useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t) }, [])

  const run = async () => {
    setBusy(true)
    try { const r = await call('/run'); toast?.(r.message || '已开始'); await load() } finally { setBusy(false) }
  }
  const restore = async (name) => {
    if (!window.confirm('恢复 ' + name + '？\n会先暂存 Aurabot 数据/会话，恢复 Core/附件，完成后需要重启 DSH。')) return
    setBusy(true)
    try { const r = await call('/restore', { name }); toast?.(r.message || '已开始'); await load() } finally { setBusy(false) }
  }
  const del = async (name) => {
    if (!window.confirm('删除备份 ' + name + '？')) return
    const r = await call('/delete', { name }); toast?.(r.message || 'ok'); await load()
  }
  const s3test = async () => {
    const r = await call('/s3/test'); toast?.(r.message || (r.ok ? 'S3 正常' : 'S3 失败'))
  }
  const reschedule = async () => { const r = await call('/reschedule'); toast?.(r.ok ? '定时已应用' : '失败'); await load() }

  const st = status?.state || {}
  const s = status?.settings || settings || {}
  const backups = status?.backups || []
  const fmt = (n) => n ? new Date(n).toLocaleString() : '—'
  const mb = (n) => (n / 1024 / 1024).toFixed(1) + ' MB'

  return h('div', null,
    h(ui.Card, { title: '迁移与备份' },
      h(ui.Row, null,
        h('span', { className: 'ab-small' }, st.running ? '⏳ 正在执行…' : '空闲'),
        h('span', { className: 'ab-small ab-muted' }, '定时：' + (s.enabled ? `每 ${s.intervalHours} 小时` : '关') + ' · 下次：' + (st.nextAt ? fmt(st.nextAt) : '—'))
      ),
      h(ui.Row, null,
        h(ui.Btn, { onClick: run, disabled: busy || st.running }, '立即备份'),
        h(ui.Btn, { onClick: reschedule }, '应用定时设置'),
        (s.s3Enabled ? h(ui.Btn, { onClick: s3test }, '测试 S3') : null)
      ),
      st.lastError ? h('p', { className: 'ab-small', style: { color: '#c00' } }, '最近错误：' + st.lastError) : null,
      st.last ? h('p', { className: 'ab-small ab-muted' },
        '最近备份：' + st.last.name + ' · ' + mb(st.last.bytes) + ' · ' + st.last.sessions + ' 会话' +
        (st.last.core ? ' · 含 Core' : '') + (st.last.attachments ? ' · 含附件' : '') +
        (st.last.uploaded ? ' · 已上传 S3' : '')
      ) : null,
      st.lastRestore ? h('p', { className: 'ab-small ab-muted' }, '最近恢复：' + st.lastRestore.name + ' @ ' + fmt(st.lastRestore.at) + '（重启 DSH 生效）') : null
    ),
    h(ui.Card, { title: '本地备份（保留最近 ' + (s.keepLocal || 7) + ' 份）' },
      backups.length ? backups.map((b) => h(ui.Row, { key: b.name },
        h('span', { className: 'ab-small', style: { flex: 1 } }, b.name + '  ·  ' + mb(b.bytes) + '  ·  ' + fmt(b.at)),
        h(ui.Btn, { onClick: () => restore(b.name), disabled: busy || st.running }, '恢复'),
        h(ui.Btn, { onClick: () => del(b.name) }, '删除')
      )) : h(ui.Empty, { icon: '🗂', text: '还没有备份。点「立即备份」生成第一份。' })
    ),
    h(ui.Card, { title: '说明' },
      h('p', { className: 'ab-small ab-muted' },
        '备份内容：Aurabot 数据（记忆/聊天记录/配置/模块/媒体）+ Aurabot 工作区的 DSH 会话。' +
        '装了 ParaHuman Core 时可选带上长期记忆库；DSH 全局附件可选。' +
        '恢复时 Aurabot 数据走官方「下次启动替换」机制，Core/附件由本模块直接恢复，完成后需要重启 DSH。'
      ),
      h('p', { className: 'ab-small ab-muted' }, '备份文件含 API Key / Cookie，只放本机或你自己的 S3，不要外传。')
    )
  )
}