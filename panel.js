// 面板：状态 + 手动备份/恢复 + 保留份数提示
const { useState, useEffect } = React

return function Panel({ settings, save, toast }) {
  const [status, setStatus] = useState(null)
  const [busy, setBusy] = useState(false)
  const [s3items, setS3items] = useState([])

  const load = async () => {
    try { const r = await call('/status'); if (r && r.ok) setStatus(r) } catch (e) { toast?.('读取状态失败：' + e.message) }
  }
  const loadS3 = async () => {
    try { const r = await call('/s3/list'); setS3items(r?.ok ? (r.items || []) : []) } catch { setS3items([]) }
  }
  useEffect(() => { load(); loadS3(); const t = setInterval(() => { load(); loadS3() }, 2000); return () => clearInterval(t) }, [])
  const refresh = async () => { await load(); await loadS3(); toast?.('已刷新') }
  const ackRestore = async () => { const r = await call('/restore/ack'); toast?.(r.message || 'ok'); await load() }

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
  const restoreS3 = async (key) => {
    if (!window.confirm('从 S3 恢复 ' + key + '？\n会先下载到本地再走恢复流程。')) return
    setBusy(true)
    try { const r = await call('/s3/restore', { key }); toast?.(r.message || '已开始'); await load(); await loadS3() } finally { setBusy(false) }
  }
  const reschedule = async () => { const r = await call('/reschedule'); toast?.(r.ok ? '定时已应用' : '失败'); await load() }

  const st = status?.state || {}
  const s = status?.settings || settings || {}
  const backups = status?.backups || []
  const fmt = (n) => n ? new Date(n).toLocaleString() : '—'
  const mb = (n) => (n / 1024 / 1024).toFixed(1) + ' MB'
  const p = st.progress
  const progressText = p ? (p.phase === 'upload' ? '上传 ' + (p.percent || 0) + '%' + (p.total ? ' · ' + mb(p.sent || 0) + ' / ' + mb(p.total) : '') : p.phase === 's3-download' ? '下载 ' + (p.percent || 0) + '%' + (p.total ? ' · ' + mb(p.sent || 0) + ' / ' + mb(p.total) : '') : p.phase === 'restore' ? (p.step === 'stage' ? '暂存 Aurabot 数据/会话…' : p.step === 'core' ? '恢复 Core…' : p.step === 'attachments' ? '恢复附件 ' + (p.current || 0) + '/' + (p.total || 0) : '解包 ' + (p.current || 0) + '/' + (p.total || 0) + ' · ' + (p.percent || 0) + '%') : p.phase === 'prepare' ? '准备中…' : '打包 ' + (p.current || 0) + '/' + (p.total || 0) + ' · ' + (p.percent || 0) + '%') : null

  return h('div', null,
    h(ui.Card, { title: '迁移与备份' },
      h(ui.Row, null,
        h('span', { className: 'ab-small' }, st.running ? '⏳ 正在执行…' : '空闲'),
        h('span', { className: 'ab-small ab-muted' }, '定时：' + (s.enabled ? `每 ${s.intervalHours} 小时` : '关') + ' · 下次：' + (st.nextAt ? fmt(st.nextAt) : '—'))
      ),
      h(ui.Row, null,
        h(ui.Btn, { onClick: run, disabled: busy || st.running }, '立即备份'),
        h(ui.Btn, { onClick: refresh }, '刷新'),
        h(ui.Btn, { onClick: reschedule }, '应用定时设置'),
        (s.s3Enabled ? h(ui.Btn, { onClick: s3test }, '测试 S3') : null)
      ),
      progressText ? h('p', { className: 'ab-small' }, '进度：' + progressText) : null,
      progressText ? h('div', { style: { height: '6px', background: '#eee', borderRadius: '3px', overflow: 'hidden', margin: '4px 0 8px' } }, h('div', { style: { height: '6px', width: (p.percent || 0) + '%', background: '#4a90e2', transition: 'width .3s' } })) : null,
      st.lastError ? h('p', { className: 'ab-small', style: { color: '#c00' } }, '最近错误：' + st.lastError) : null,
      st.last ? h('p', { className: 'ab-small ab-muted' },
        '最近备份：' + st.last.name + ' · ' + mb(st.last.bytes) + ' · ' + st.last.sessions + ' 会话' +
        (st.last.core ? ' · 含 Core' : '') + (st.last.attachments ? ' · 含附件' : '') +
        (st.last.uploaded ? ' · 已上传 S3' : '')
      ) : null,
      st.lastRestore ? h('p', { className: 'ab-small ab-muted' }, '最近恢复：' + st.lastRestore.name + ' @ ' + fmt(st.lastRestore.at) + '（重启 DSH 生效）') : null,
      status?.backupDir ? h('p', { className: 'ab-small ab-muted' }, '备份目录：' + status.backupDir) : null
    ),
    (st.lastRestore && st.lastRestore.restartRequired ? h(ui.Card, { title: '需要重启 DSH' },
      h('p', { className: 'ab-small', style: { color: '#c00' } }, '恢复已完成：Aurabot 数据/会话和 Core/附件已就位。请完全退出并重新启动 DSH 客户端后生效。'),
      h(ui.Btn, { onClick: ackRestore }, '我知道了')
    ) : null),
    h(ui.Card, { title: '本地备份（保留最近 ' + (s.keepLocal || 7) + ' 份）' },
      backups.length ? backups.map((b) => h(ui.Row, { key: b.name },
        h('span', { className: 'ab-small', style: { flex: 1 } }, b.name + '  ·  ' + mb(b.bytes) + '  ·  ' + fmt(b.at)),
        h(ui.Btn, { onClick: () => restore(b.name), disabled: busy || st.running }, '恢复'),
        h(ui.Btn, { onClick: () => del(b.name) }, '删除')
      )) : h(ui.Empty, { icon: '🗂', text: '还没有备份。点「立即备份」生成第一份。' })
    ),
    (s.s3Enabled ? h(ui.Card, { title: 'S3 备份（' + (s.s3Configured ? '已连接' : '未配置完整') + '）' },
      s3items.length ? s3items.map((b) => h(ui.Row, { key: b.key },
        h('span', { className: 'ab-small', style: { flex: 1 } }, b.key + (b.bytes ? '  ·  ' + mb(b.bytes) : '') + (b.at ? '  ·  ' + b.at : '')),
        h(ui.Btn, { onClick: () => restoreS3(b.key), disabled: busy || st.running || !s.s3Configured }, '从 S3 恢复')
      )) : h(ui.Empty, { icon: '☁️', text: s.s3Configured ? 'S3 前缀下还没有备份。' : '先在设置里填完 S3 配置。' })
    ) : null),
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