// 把 CorrectionEngine 的结算读模型渲染成中文运营报告（终端 / 演示输出用）。

const line = (s = '') => s;

function fmtCustodyLocation(loc) {
  if (!loc || loc === 'unknown') return '位置未知';
  const [kind, ...rest] = loc.split(':');
  const tail = rest.join(':');
  switch (kind) {
    case 'holder': {
      const h = tail.startsWith('order:') ? tail.slice('order:'.length) : tail;
      return `收件人持有（预约 ${h}）`;
    }
    case 'counter': return `柜台 ${tail}`;
    case 'stock': return `备用库存 ${tail}`;
    case 'dock': return `码头待转区 ${tail}`;
    case 'ferry': return `船上（${tail}）`;
    case 'compliance': return `合规柜台 ${tail}`;
    case 'pack': return '封装台';
    default: return loc;
  }
}

function fmtCandidate(c) {
  if (c.kind === 'original') {
    const route = c.transfer ? `；船链 ${c.transfer.id}/${c.transfer.ferry} 状态 ${c.transfer.state}`
      + (c.transfer.receipts.length ? `，回执 ${c.transfer.receipts.map((r) => `${r.stage}:${r.receipt}`).join('、')}` : '') : '';
    return `  - [原件] ${c.item}：${fmtCustodyLocation(c.location)} → ${c.readyNow ? '现在可在本单柜台领取' : '尚不在本单柜台'}${route}\n    ${c.detail}`;
  }
  if (c.kind === 'accepted-designated-replacement') {
    return `  - [已接受指定替件] ${c.item}（承诺单 ${c.replacement}，${c.status}）：${fmtCustodyLocation(c.location)} → ${c.readyNow ? '可凭承诺领取' : '暂不可领'}\n    ${c.detail}`;
  }
  if (c.kind === 'designated-replacement') {
    return `  - [已分配指定替件] ${c.item}（${c.replacement}，${c.status}）：${fmtCustodyLocation(c.location)}；待通知/接受\n    ${c.detail}`;
  }
  if (c.kind === 'generic-replacement-available') {
    return `  - [通用补寄可选] ${c.replacement}：${c.items.map((i) => `${i.item}@${i.site ?? '默认站点'}${i.sameSite ? '(同站)' : '(需船运)'}`).join('、')}；最迟出发 ${c.latestDepart ?? '无'}；需通知并接受\n    ${c.detail}`;
  }
  if (c.kind === 'replacement-delivered') {
    return `  - [替换已领取] ${c.item}（${c.replacement}）：${c.detail}`;
  }
  return `  - ${JSON.stringify(c)}`;
}

function fmtBlocker(b) {
  if (b.reason === 'missing-unrecovered') return `  - [不可领] ${b.item} 原件仍丢失：${b.detail}`;
  if (b.reason === 'held-by-recipient') return `  - [不可跨领] ${b.item} 由 ${b.holderOrder} 持有：${b.detail}${b.returnPoint ? `；送回点：${b.returnPoint.name}（${b.returnPoint.desk}）` : ''}`;
  if (b.reason === 'no-free-backup') {
    const refund = b.refund;
    const refundText = refund ? `退款账户 ${refund.order} 额度 ${refund.cap}/已付 ${refund.paid}/可退余额 ${refund.balance}，下一笔具体份额 ${refund.shares.filter((x) => x.status === 'available').map((x) => `${x.shareId}=${x.amount}`).join('、') || '无'}` : '无赔付账户';
    const wl = (b.waitlist ?? []).map((w) => `等候位 #${w.position}${w.eta ? `，ETA=${JSON.stringify(w.eta)}` : ''}`).join('；');
    return `  - [无可用备用实物] ${b.replacement}：${b.detail}\n    · 退款：${refundText}\n    · 转等候：${wl || '可登记'}；最迟船次 ${b.latestDepart ?? '无'}`;
  }
  return `  - [阻挡] ${JSON.stringify(b)}`;
}

export function formatReceivable(v) {
  const lines = [];
  lines.push(`◆ 裁决：预约 ${v.order}（应寄 ${v.appointedItem}，办理柜台 ${v.desk}，快照时刻 ${v.at ?? '当前'}）实际可领`);
  for (const c of v.candidates) lines.push(fmtCandidate(c));
  for (const b of v.blockers) lines.push(fmtBlocker(b));
  for (const p of v.protectedItems) {
    lines.push(`  - [受保护不可领] ${p.item} → 属于承诺 ${p.promise}（为 ${p.forOrder}，${p.status}）：${p.reason}`);
  }
  if (v.candidates.length === 0 && v.blockers.length === 0) lines.push('  - （暂无可用实物或承诺）');
  return lines.join('\n');
}

export function formatSettlement(s, { title = '收寄与错标纠正结算报告', verdicts = [], guardBlocks = [], scenarioChecks = [] } = {}) {
  const L = [];
  L.push('='.repeat(78));
  L.push(title);
  if (s.profile?.name) L.push(`资料档案：${s.profile.name}`);
  L.push('='.repeat(78));

  L.push('\n【1】射频读数与时标边界 K 并案（读到 ≠ 交付）');
  for (const a of s.readAnalysis) {
    L.push(`  ${a.readId} tag=${a.tag} scope=${a.scope} at=${a.at} → ${a.classification}`);
    L.push(`      ${a.reason}`);
    if (a.orderId) L.push(`      并案指向：binding=${a.bindingId} item=${a.item} paper=${a.paper} order=${a.orderId}`);
  }
  for (const c of s.cases) {
    if (c.analysis) {
      L.push(`  案件 ${c.id} 状态=${c.status}；独立复核端点=[${c.reviewEndpoints.join(', ')}]`);
      L.push(`  并案结论：${c.analysis.verdict}`);
      L.push('  标签复用谱系：');
      for (const g of c.analysis.lineage) L.push(`    ${g.bindingId}: 标签 ${c.analysis.tag} → ${g.item}/${g.paper} 窗[${g.active[0]},${g.active[1]}] → order=${g.orderId}`);
    }
  }

  L.push('\n【2】双端独立复核与线上核错');
  for (const r of s.reviews) L.push(`  复核 ${r.id} @${r.at} 端点=${r.endpoint}：${r.conclusion}`);
  for (const c of s.cases) if (c.verifiedBy) L.push(`  案件 ${c.id} 已由 ${c.verifiedBy} 在 ${c.verifiedAt} 完成线上核错（复核端点 ${c.reviewEndpoints.length} 个）`);

  L.push('\n【3】原实领人的明确送回点（核错前已下达）');
  for (const d of s.returnDirections) {
    L.push(`  → ${d.order}（${d.recipient}）：${d.point.name}｜${d.point.address || '现场柜台'}｜服务 ${d.point.hours || '营业时段'}`);
    L.push(`    方式：${d.options.join(' / ')}；${d.note}；该指引在案件${d.issuedBeforeVerification ? '线上核错之前' : '核错之后'}发出`);
  }

  L.push('\n【4】实物清点与当前持有链（谁实际持货）');
  for (const cnt of s.counts) {
    L.push(`  清点 ${cnt.id} @${cnt.at} 柜台=${cnt.desk}：` + cnt.rows.map((r) => `${r.item}=${r.status}${r.torn ? '(纸签撕破)' : ''}${r.location ? `@${r.location}` : ''}`).join('，'));
  }
  for (const c of s.custody) {
    const tail = c.chain.slice(-2).map((ch) => `${ch.at ?? '?'}:${ch.from}→${ch.to}${ch.eventId ? `[${ch.eventId}]` : ''}`).join(' | ');
    L.push(`  · ${c.item}：当前=${fmtCustodyLocation(c.location)}；最近链 ${tail}`);
  }
  L.push('  旧实领清单（永久保留，撤销不改事实）：');
  for (const h of s.handovers) {
    L.push(`    ${h.id} @${h.at} ${h.kind} item=${h.item} order=${h.order} desk=${h.desk} src=${h.source}${h.reconciliation ? ` / ${h.reconciliation}` : ''}`);
  }
  if (s.rejections.length) {
    L.push('  柜台被拒动作（回连保留）：');
    for (const r of s.rejections) L.push(`    ${r.id} @${r.at} ${r.kind} ${r.item} ${r.order ?? r.ticket} 原因=${r.rejectReason}`);
  }

  L.push('\n【5】预约替换份额与具体承诺（哪份承诺已通知到人）');
  for (const q of s.quotas) L.push(`  预约 ${q.orderId}：免费替换份额 ${q.free}，已耗 ${q.consumed}，剩余 ${q.remaining}；替换单=[${q.replacementIds.join(', ')}]`);
  for (const p of s.promises) {
    L.push(`  承诺 ${p.orderId}（替 ${p.replaces}）：状态=${p.status} 指定实物=${p.item ?? '无（通用请求）'} 等级=${Array.isArray(p.grade) ? p.grade.join('|') : (p.grade ?? '-')} 最迟船次=${p.latest ?? '-'} 通知@${p.notifiedAt ?? '-'} 接受@${p.acceptedAt ?? '-'}`);
  }
  for (const w of s.waitlist) L.push(`  等候 ${w.id}：${w.replacementId} 第 ${w.position} 位，ETA=${JSON.stringify(w.eta)}`);
  for (const c of s.compliance) L.push(`  合规转办 ${c.id}：${c.item} → ${c.toDesk} @${c.at}（${c.reason}）`);

  L.push('\n【6】赔付清单与可解释余额 / 下一笔具体份额');
  for (const a of s.refunds) {
    L.push(`  账户 ${a.order}：额度 max=${a.cap} 已真实支付 paid=${a.paid} 余额 balance=${a.balance}`);
    for (const e of a.entries) L.push(`    - 份额 ${e.shareId}：${e.amount} @${e.at} [${e.status ?? 'paid'}] ${e.reason ?? ''}`);
    for (const sh of a.shares.filter((x) => x.status === 'available')) L.push(`    + 接下来可退具体份额 ${sh.shareId} = ${sh.amount}`);
  }

  L.push('\n【7】两个柜台：名单模式、版本启用与离线回连三分类');
  const deskViews = new Map(s.desks.map((d) => [d.desk, d]));
  for (const d of s.desks) {
    L.push(`  柜台 ${d.desk} mode=${d.mode} 清账=${d.cleared ? `是@${d.clearedAt}` : '否'} 实启版本=${d.activeVersion ?? '-'} 整份名单=[${d.roster.join(',') || '空'}] 条目=[${d.entry.map((e) => `${e.ticket}:${e.op}@v${e.version}`).join(',') || '空'}] 同步次数=${d.syncCount}`);
  }
  for (const m of s.manifests) {
    const dv = deskViews.get(m.desk);
    const enabled = dv && (dv.activeVersion === m.version || dv.enabledVersions?.includes(m.version));
    L.push(`  名单 ${m.desk} v${m.version} 资料kind=${m.kind}${enabled ? ' → 已实启' : '（仅收到/未启用）'} issued=[${(m.issued ?? []).join(',')}] revoked=[${(m.revoked ?? []).join(',')}] entries=${m.entries ? JSON.stringify(m.entries) : '-'}`);
  }
  for (const sync of s.syncs) {
    L.push(`  回连包 ${sync.syncId} @${sync.at} @${sync.desk}：实领 ${sync.collected.length} / 归还 ${sync.returned?.length ?? 0} / 被拒 ${sync.rejected.length} / 未写最终回执 ${sync.unreceipted.length} / 去重 ${sync.duplicates.length}`);
    for (const b of sync.collected) L.push(`      实领·${b.clientId} ${b.item} ${b.order} → ${b.reconciliation}`);
    for (const b of (sync.returned ?? [])) L.push(`      归还·${b.clientId} ${b.item} ${b.order} → ${b.reconciliation}`);
    for (const b of sync.rejected) L.push(`      被拒·${b.clientId} ${b.item} ${b.order ?? b.ticket} → ${b.rejectReason}`);
    for (const b of sync.unreceipted) L.push(`      无最终回执·${b.clientId} ${b.item} ${b.order} → ${b.reconciliation}`);
  }
  for (const g of guardBlocks) L.push(`  客服清账闸口拦截：${g.targetType}:${g.targetId} @${g.at} → ${g.code}（${g.message}）`);

  L.push('\n【8】船期、锁定待运与半途交接 / 停船分支');
  for (const f of s.ferries) L.push(`  船期 ${f.id}：出发 ${f.depart} → 到达 ${f.arrive}${f.closedAt ? `；已于 ${f.closedAt} 关船` : ''}`);
  for (const t of s.transfers) {
    L.push(`  交接单 ${t.id}：${t.item} → ${t.ferry}（${t.kind}${t.order ? `，单 ${t.order}` : ''}）状态=${t.state} 锁定@${t.lockAt}`);
    for (const r of t.receipts) L.push(`      回执 ${r.stage} @${r.at} 号=${r.receipt} ${r.from}→${r.to} ${r.note ?? ''}`);
  }

  L.push('\n【9】运营每日核对（码头待转箱 / 柜台在途权益 / 客服费用）');
  const rec = s.reconciliation;
  L.push(`  @${rec.at} 汇总：码头待转 ${rec.totals.dockWaiting} 箱，船上在途 ${rec.totals.inTransit} 箱；赔付授权 ${rec.totals.feeAuthorized}，已付 ${rec.totals.feePaid}，可退余额 ${rec.totals.feeBalance}`);
  for (const b of rec.dockBoxes) L.push(`    码头/船：${b.item} ${b.location} transfer=${b.transferId ?? '-'} state=${b.transferState} 回执=${b.receipts.length}`);
  for (const e of rec.counterEntitlements) L.push(`    权益：${e.entitlement} ${e.type} desk=${e.desk ?? '-'} status=${e.status} item=${e.item ?? '-'} accepted=${e.accepted ?? '-'}`);
  for (const f of rec.feeLedger) L.push(`    费用：${f.order} cap=${f.cap} paid=${f.paid} balance=${f.balance}`);

  if (verdicts.length) {
    L.push('\n【10】重新联网后的实际领取裁决（一件已退、另一件丢失）');
    for (const v of verdicts) L.push(formatReceivable(v));
  }

  if (scenarioChecks.length) {
    L.push('\n【11】场景不变量核验');
    for (const c of scenarioChecks) L.push(`  ${c.ok ? '✅' : '❌'} ${c.name}${c.detail ? ` —— ${c.detail}` : ''}`);
  }
  L.push('='.repeat(78));
  return L.join('\n');
}
