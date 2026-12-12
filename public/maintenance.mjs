const labels = {
  OK:'环境核验通过', VM_OFF:'虚拟机未运行', SSH_UNAVAILABLE:'SSH 未连接', SSH_TIMEOUT:'SSH 连接超时',
  SSH_AUTH:'SSH 认证失败', SSH_HOST_KEY:'主机身份未通过验证', PROBE_TIMEOUT:'SSH 已连接，体检超时',
  PROBE_INCOMPLETE:'SSH 已连接，体检未完成', EGRESS_UNVERIFIED:'出口未确认', ENV_REJECTED:'环境未通过检查', CHECK_ERROR:'体检未完成',
};
const time = t => t ? new Date(t).toLocaleString('zh-CN',{hour12:false}) : '暂无';
const status = (b, yes, no) => b === true ? '✓ '+yes : b === false ? '○ '+no : '? 未确认';

export function installMaintenance(panel, api) {
  let request = 0;
  panel.innerHTML = `
    <style>
      #maintenancePanel .mt-head {display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
      #maintenancePanel .mt-status {display:flex;gap:8px 20px;flex-wrap:wrap;padding-block:12px;font-size:13px}
      #maintenancePanel .mt-sub {color:var(--muted);font-size:12px;line-height:1.7;overflow-wrap:anywhere}
      #maintenancePanel summary {cursor:pointer;font-weight:600;font-size:13px;padding:10px 0 2px}
      #maintenancePanel table {width:100%;font-size:12px;font-variant-numeric:tabular-nums;text-align:left;border-collapse:collapse}
      #maintenancePanel :is(th,td) {padding:8px;border-bottom:1px solid var(--line);white-space:nowrap}
      #maintenancePanel th {position:sticky;top:0;background:var(--surface)}
    </style>
    <div class="mt-head"><strong>运行记录与版本</strong>
      <div style="display:flex;gap:6px;flex-wrap:wrap"><button class="btn sm" id="mtRefresh">核验文件通道</button>
      <button class="btn sm" id="mtDownload" disabled>导出脱敏报告</button></div>
    </div>
    <div id="mtSummary" role="status" class="mt-status">正在读取运行记录…</div>
    <div id="mtBuild" class="mt-sub"></div><div id="mtNote" class="mt-sub"></div>
    <details><summary id="mtTitle">检查时间线</summary>
      <div style="overflow:auto;max-height:255px"><table aria-label="最近的环境检查"><thead><tr><th>检测时间</th><th>结果</th><th>总耗时</th><th>出口查询</th><th>错误码</th></tr></thead><tbody></tbody></table></div>
      <div class="mt-sub">保留最近 14 天，最多 512 条。导出当前报告与时间线，不包含地址、账号、项目路径、会话内容和原始日志。</div>
    </details>`;
  const el = id => panel.querySelector('#mt'+id);
  function render(report) {
    const {mount:m, events, app, firstFailure, lastSuccess, mode} = report;
    const latest = events.at(-1);
    const rows = [latest ? `最近检查：${labels[latest.code]} · ${time(latest.at)}` : '还没有环境检查记录'];
    if (mode === 'vps') rows.push(`后台：${status(m.running,'在线','未运行')}`,`文件隧道：${m.standby?'○ 待命':status(m.tunnel,'在线','未连接')}`,
      `远端挂载：${m.standby?'○ 按需连接':status(m.mounted,'已核验','未挂载')}`, `算力桥：${status(m.compute,'就绪','未就绪')}`);
    el('Summary').replaceChildren(...rows.map(t => {const s=document.createElement('span'); s.textContent=t; return s;}));
    el('Build').textContent = `主服务 ${app.version} · ${app.build} · ${app.verified?'启动时源码校验通过':'源码与发布清单未核对一致'}${m.running ? `  /  后台 ${m.version || '旧版或未识别'}${m.version !== app.version ? '（空闲后需重启后台）':''}`:''}`;
    el('Note').textContent = [firstFailure ? `本轮首次异常：${time(firstFailure.at)} ${labels[firstFailure.code]}` : '',`最近通过：${time(lastSuccess)}`,report.disk?'':'记录仅保存在内存中'].filter(Boolean).join('  ·  ');
    el('Title').textContent=`检查时间线（${events.length}）`;
    const duration = ms => ms == null ? '—' : `${ms} ms`;
    const body = panel.querySelector('tbody'); body.replaceChildren();
    for (const e of [...events].reverse()) {
      const tr = body.insertRow();
      for (const v of [time(e.at), (e.code === 'OK' ? '✓ ' : '△ ') + labels[e.code],duration(e.ms),duration(e.egressMs),e.code === 'OK'?'—':e.code]) tr.insertCell().textContent = v;
    }
    el('Download').onclick = () => {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:'application/json'}));
      link.download = `cage-health-${report.at}.json`; link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),10000);
    };
    el('Download').disabled = false;
  }
  async function load(live=false) {
    const id = ++request;
    el('Refresh').disabled = true;
    el('Download').disabled = true;
    try {
      const report = await api('/api/maintenance/report'+(live?'?live=1':''));
      if (id !== request) return;
      if (report.schema !== 1) throw Error();
      render(report);
    } catch {
      if (id !== request) return;
      el('Summary').textContent='无法取得报告。若刚更新，请在任务结束后重启 Cage 主服务。';
      el('Build').textContent=el('Note').textContent='';
      panel.querySelector('tbody').replaceChildren(); el('Title').textContent='检查时间线';
    } finally { if (id === request) el('Refresh').disabled = false; }
  }
  el('Refresh').onclick=()=>load(true);
  return {load};
}
