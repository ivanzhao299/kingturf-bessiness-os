#!/usr/bin/env node
// 结构门禁（只读扫描，复用既有 TypeScript 开发依赖）。用法：
//   node scripts/analysis/structure-gate.mjs [--report]   常规运行拦截；--report 仅用于诊断
//   node scripts/analysis/structure-gate.mjs --selftest   对内置违规样本断言各规则可拦截（供 node --test 之外的快速自检）
// 规则（HARNESS-RULES §4.2 品味不变量）：
//   G1 文件大小：非测试源 .ts ≤ MAX_FILE_LINES（D5 已启用：800）
//   G2 嵌套深度：API routes/批次3新web目录为AST词法函数/控制流，其余保留原格式缩进（上限5）
//   G3 SQL 原始输入插值（TD-SEC-005，始终强制）：apps/api/src 模板字符串中禁止以原始请求对象开头的插值
//   G4 路由表校验约束（始终强制，批次 2 前待命）：apps/api/src/routes/** 的路由定义必须声明 validate
//   G5 完整函数跨度：全生产src AST ≤200，独立逐函数限期存量表
// 每条失败信息必须包含修复指令（§4.2 硬要求）。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { scanFunctionLengths } from './function-length.mjs';

export const MAX_FILE_LINES = 800;
export const MAX_NESTING = 5;

// 显式豁免白名单：文件 → { 原因, 到期 }。到期批次完成后必须移除；新增豁免须登记台账。
export const SIZE_WHITELIST = new Map([
  ['apps/api/src/app.ts', { reason: 'TD-API-001 buildApp 巨函数', due: '批次 2' }],
  [
    'apps/api/src/commercial-repositories.ts',
    { reason: '最大仓储域', due: '批次 2（分域 handler 化时拆分）' },
  ],
  ['apps/api/src/complaint-repositories.ts', { reason: '单域仓储超限', due: '批次 2' }],
  ['apps/api/src/platform-repositories.ts', { reason: '单域仓储超限', due: '批次 2' }],
  ['packages/domain/src/index.ts', { reason: '共享域包单文件', due: '批次 4 后评估拆分' }],
  ['apps/api/src/repositories.ts', { reason: '组织员工主数据仓储', due: '批次 2' }],
  ['apps/api/src/crm-repositories.ts', { reason: '单域仓储超限', due: '批次 2' }],
]);

// G2 专用豁免：≤800 行但嵌套超限的存量仓储文件；按对应批次完成后移除。
const NESTING_EXTRA = new Map(
  [
    'business-document-repositories.ts',
    'collection-repositories.ts',
    'commission-repositories.ts',
    'contract-document-repositories.ts',
    'manufacturing-repositories.ts',
    // U3-MFG-3（隔离协议批）：制造域 additive 只读仓储自 manufacturing-repositories
    // 按 G1 拆分迁出（方法体/投影 SQL 逐字节迁移，行为守恒）——继承父条目的存量
    // 嵌套热点豁免；同到期批次（分域 handler 化时与父文件一并压平）。
    'manufacturing-read-repositories.ts',
    'mrp-repositories.ts',
    'order-360-repositories.ts',
    'procurement-repositories.ts',
    'production-cost-repositories.ts',
    'production-repositories.ts',
    'quality-repositories.ts',
    'risk-repositories.ts',
    'shipment-repositories.ts',
  ].map((f) => [
    `apps/api/src/${f}`,
    { reason: '存量嵌套热点（6-8 层）', due: '批次 2（分域 handler 化时压平）' },
  ]),
);

// ADR-0014/U1：组件层（apps/web/src/ui-kit 与 packages/ui/src）与既有 web 模块同口径——
// G2 用 AST 控制流深度而非格式缩进（JSX 标记深度不计嵌套），TSX 按 XML 方言解析。
export const isNewWebModule = (path) =>
  /^apps\/web\/src\/(?:shared|crm|commercial|governance|ui-kit)\//u.test(path) ||
  /^packages\/ui\/src\//u.test(path);

export function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'dist' || entry === 'node_modules') continue;
      if (
        entry === 'routes' &&
        full !== 'apps/api/src/routes' &&
        !full.startsWith('apps/api/src/routes/') &&
        !isNewWebModule(full)
      )
        continue;
      walk(full, out);
    } else out.push(full);
  }
  return out;
}

// ADR-0014/U1：组件层 .tsx 与 .ts 同门禁（G1/G2 纳管；test/spec/d 与 /test/ 目录排除口径一致）。
export const isSourceTs = (p) =>
  (p.endsWith('.ts') || p.endsWith('.tsx')) &&
  !p.endsWith('.test.ts') &&
  !p.endsWith('.spec.ts') &&
  !p.endsWith('.test.tsx') &&
  !p.endsWith('.spec.tsx') &&
  !p.endsWith('.d.ts') &&
  !p.includes('/test/');

// G1/G2：对单文件内容计算违规（导出供自测复用）
export function sizeViolations(path, lines) {
  const wl = SIZE_WHITELIST.get(path);
  if (wl) return [{ rule: 'G1', path, lines, whitelisted: true, ...wl }];
  return lines > MAX_FILE_LINES ? [{ rule: 'G1', path, lines, whitelisted: false }] : [];
}

export function nestingViolations(path, content) {
  const wl = SIZE_WHITELIST.has(path) || NESTING_EXTRA.has(path);
  let maxIndent = 0;
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    const indent = Math.floor(line.match(/^ */)[0].length / 2);
    if (indent > maxIndent) maxIndent = indent;
  }
  if (maxIndent <= MAX_NESTING) return [];
  return [{ rule: 'G2', path, maxIndent, whitelisted: wl, ...(NESTING_EXTRA.get(path) ?? {}) }];
}

export function routeNestingMetrics(content, kind = ts.ScriptKind.TS) {
  // TS 5.9 会按文件名扩展名覆盖 scriptKind：tsx 方言必须配 .tsx 文件名。
  const source = ts.createSourceFile(
    kind === ts.ScriptKind.TSX ? 'route.tsx' : 'route.ts',
    content,
    ts.ScriptTarget.Latest,
    true,
    kind,
  );
  let maxDepth = 0;
  let line = 1;
  function visit(node, depth) {
    const fn = ts.isFunctionLike(node) && !!node.body;
    const elseIf =
      ts.isIfStatement(node) && ts.isIfStatement(node.parent) && node.parent.elseStatement === node;
    const control =
      (ts.isIfStatement(node) && !elseIf) ||
      ts.isConditionalExpression(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isSwitchStatement(node) ||
      ts.isTryStatement(node);
    const next = depth + (fn || control ? 1 : 0);
    if (next > maxDepth) {
      maxDepth = next;
      line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    }
    // No function reset: default arguments and expression arrow bodies included.
    node.forEachChild((child) => visit(child, next));
  }
  visit(source, 0);
  return {
    maxDepth,
    line,
    parseErrors: source.parseDiagnostics.map((error) =>
      ts.flattenDiagnosticMessageText(error.messageText, ' '),
    ),
  };
}

export function routeNestingViolations(path, content) {
  const metrics = routeNestingMetrics(
    content,
    path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  if (metrics.parseErrors.length) return [{ rule: 'G2', path, ...metrics, whitelisted: false }];
  if (metrics.maxDepth <= MAX_NESTING) return [];
  return [{ rule: 'G2', path, ...metrics, whitelisted: false }];
}

// G3：SQL 模板字符串插值白名单（TD-SEC-005：只允许 $N 占位符构造与明确登记的白名单，其余一律失败）。
// 设计原则（经两轮人工复核收紧）：**形状模式必须绑定可信根**——正则只限表达式形状不足以建立信任，
// 每类模式的变量根/函数名/枚举表都在下方显式登记（枚举自 2026-10-12 对 apps/api/src
// 全部 74 种现存插值形态的清点），新增任何根 = 修改这里的登记并说明理由。
const SQL_TEMPLATE_RE = /`(?:[^`\\]|\\.)*`/gs;
const SQL_KEYWORD_RE =
  /\b(SELECT|INSERT INTO|UPDATE |DELETE FROM|EXISTS|JOIN | WHERE | AND | OR | ORDER BY | GROUP BY | RETURNING)\b/i;

// ① 占位符序号构造：String(<offset/values 算式>)——操作数只允许 offset、values.length、values.push(<标识符链>) 与整数字面量
const PLACEHOLDER_ARG_RE =
  /^(?:offset|values\.(?:length|push\([A-Za-z_$][\w$.]*\))|\d+)(?:\s*[+-]\s*(?:offset|values\.(?:length|push\([A-Za-z_$][\w$.]*\))|\d+))*$/;
// ② SQL 片段组合：根 ∈ 可信片段变量（secured/scope/s/scoped/authorized/leadScope/opportunityScope），
//    属性限 .sql/.predicate，可选一个双字面量参数的方法后缀（replaceAll('c.', 'cu.')）
const TRUSTED_FRAGMENT_ROOTS = new Set([
  'secured',
  'scope',
  's',
  'scoped',
  'authorized',
  'leadScope',
  'opportunityScope',
]);
const SQL_FRAGMENT_RE = /^[\w$]+\.(sql|predicate)(?:\.[\w]+\('[^']*'(?:,\s*'[^']*')*\))?$/;
// ③ 片段调用式：仅登记的安全函数与参数形态 scope(context, '<字面量>', <数字>).sql（首参钉死 context）
const SQL_CALL_FRAGMENT_RE = /^scope\(context, '[^']*', \d+\)\.(sql|predicate)$/;
// ④ 子句拼接：根 ∈ 已登记变量（clauses/where）
const TRUSTED_JOIN_ROOTS = new Set([
  'clauses',
  'where',
  // Count queries reuse code-owned filters; values remain bound as $N parameters.
  'customerPageCountPredicates',
  'opportunityPageCountPredicates',
]);
const CLAUSE_JOIN_RE = /^[\w$]+\.join\(' AND '\)$/;
// ⑤ 双字面量分支三元：条件任意（可含 ?. 与函数调用）但整条表达式禁止反引号（防嵌套模板），
//    两个分支必须是纯字符串字面量——SQL 文本只能取两个固定常量之一
const LITERAL_TERNARY_RE = /^[^`]*\?\s*('[^'`]*'|"[^"`]*")\s*:\s*('[^'`]*'|"[^"`]*")$/;
// ⑥ 权限门控列清单：根限 timelineAllowed/allowed 两个代码内对象
const GATED_LIST_RE = /^(timelineAllowed|allowed)\.\w+$/;
// ⑦ 枚举表索引：仅显式登记的「表[键]」对（definitions[view]）
const TRUSTED_ENUM_INDEXES = new Set(['definitions[view]']);
// ⑧ 代码内枚举/别名/表名/占位符串：精确字符串 Set
const SQL_ENUM_NAMES = new Set([
  // Executive dashboard source predicates are generated only by recordScopeSql
  // from the authenticated actor, grants and typed anchors; all values remain $N params.
  'ordersScope',
  'quotesScope',
  'commissionsScope',
  'opportunitiesScope',
  'arScope',
  'allocationsScope',
  'risksScope',
  // Directory filters bind each input. Ordering selects one of three fixed employee columns.
  'peopleFilterSql',
  'peopleSortSql',
  // U3-COM-3（主协调已批分域迁移）：报价视图 SELECT 提取为模块常量供三处复用
  //（listCommercialView/listQuotePage/findQuoteRevision），SQL 字节与提取前逐字一致。
  'QUOTES_VIEW_SELECT',
  // U3-COM-5（主协调已批分域迁移）：CTR 视图 SELECT 提取为模块常量供两处复用
  //（listCommercialView/findCtr），SQL 字节与提取前逐字一致。
  'CTRS_VIEW_SELECT',
  // U3-PROC-1（供应链域迁移，同 COM 先例）：供应商行投影（to_jsonb+qualifications
  // 聚合）提取为模块常量供三处复用（list/listSupplierPage/findSupplier），SQL 字节
  // 与提取前逐字一致；请求值（cursor/status/limit）一律经 values.push 参数化。
  'SUPPLIER_ITEM_PROJECTION',
  // PROC-6A: fixed supplier-quote projection shared with the unchanged legacy list SQL.
  'SUPPLIER_QUOTE_PROJECTION',
  // PROC-6B: fixed inventory ledger columns and tenant-bound joins shared with legacy reads.
  'INVENTORY_LEDGER_PROJECTION',
  'INVENTORY_LEDGER_FROM',
  // U3-PROC-2（供应链域迁移，同 SUPPLIER 先例）：RFQ 行投影（to_jsonb+lines 聚合）
  // 提取为模块常量供两处复用（list/listRfqs），SQL 字节与提取前逐字一致；status
  // 筛选值一律经 values.push 参数化。
  'RFQ_ITEM_PROJECTION',
  // U3-PROC-4（供应链域迁移，同 RFQ 先例）：收货单行投影（to_jsonb+poNumber+
  // lines 批次/库位聚合）提取为模块常量供两处复用（list/listGoodsReceipts），
  // SQL 字节与提取前逐字一致；收货单不可变事实无筛选。
  'GOODS_RECEIPT_ITEM_PROJECTION',
  // U3-PROC-3（供应链域迁移，同 RFQ 先例）：采购单行投影（to_jsonb+supplierName+
  // lines 含 receivedQuantity 聚合）提取为模块常量供两处复用（list/
  // listPurchaseOrders），SQL 字节与提取前逐字一致；status 筛选值经 values.push
  // 参数化（复用已登记 statusClause 片段）。
  'PURCHASE_ORDER_ITEM_PROJECTION',
  // U3-MFG-1（生产域迁移，同 SUPPLIER 先例）：物料版本行投影（to_jsonb 版本列 +
  // 物料根列）提取为模块常量供三处复用（list/listItemPage/findItem 版本列表），
  // SQL 字节与提取前逐字一致；请求值（itemType/status/query/cursor/limit）一律经
  // values.push 参数化，(sku,version) 键集片段复用已登记 keyset 变量。
  'ITEM_VERSION_PROJECTION',
  // U3-MFG-2（生产域迁移，同 ITEM 先例）：BOM 版本行投影（to_jsonb 版本列 + BOM 头
  // 列 + lines 聚合含组件/替代料）提取为模块常量供两处复用（list/listBomPage），
  // SQL 字节与提取前逐字一致；请求值（status/query/productType/cursor/limit）一律
  // 经 values.push 参数化，(code,version) 键集片段复用已登记 keyset 变量。
  'BOM_VERSION_PROJECTION',
  // U3-MFG-2（同 ITEM 先例）：BOM 详情行项投影（组件含物料根/类型/单位 + 替代料含
  // 换算系数），版本行项与层级树共用；行项键集经 ANY($N::uuid[]) 参数化。
  'BOM_LINE_DETAIL_PROJECTION',
  // TD-MFG-001: fixed item_id / bom_id / routing_id from the manufacturing version map.
  'manufacturingVersionRootColumn',
  // U3-MFG-3（生产域迁移，同 ITEM/BOM 先例）：工艺路线版本行投影（to_jsonb 版本列 +
  // 路线头列 + operations 聚合按 sequence 升序）提取为模块常量供三处复用（list/
  // listRoutingPage/findRouting），SQL 字节与提取前逐字一致；请求值（status/query/
  // productType/cursor/limit）一律经 values.push 参数化。
  'ROUTING_VERSION_PROJECTION',
  // Detail-only exact decimal text for manufacturing version continuation.
  'ROUTING_VERSION_DETAIL_PROJECTION',
  // U3-MFG-4（生产域迁移，同 ITEM/BOM/ROUTING 先例）：工单行投影（to_jsonb 工单列
  // + sku/itemName/生效状态 + 工序/物料/报工/成品卷/事件五聚合）提取为模块常量供
  // legacy list、additive 分页与详情根行三处复用，SQL 字节与提取前逐字一致；请求值
  // （state/query/cursor/limit）一律经 values.push 参数化。
  'PRODUCTION_ORDER_PROJECTION',
  // OPS-1: fixed legacy quality SELECT/FROM/tenant clause shared by default, detail, and
  // keyset reads. State, search, cursor and limit remain bound parameters.
  'QUALITY_PLANS_SELECT',
  'QUALITY_INSPECTIONS_SELECT',
  'QUALITY_LOTS_SELECT',
  // OPS-2: fixed shipment ledger projection, joins and tenant clause. Filters are bound.
  'SHIPMENT_RELEASE_SELECT',
  // MFG-6（生产域迁移，同 PRODUCTION_ORDER 先例）：MRP 行投影（计划政策 / 需求信号 / 计算批次
  // 含 calculations、proposals 两个聚合 / 建议）提取为模块常量，供 legacy list（MRP_LIST_QUERIES
  // 三条查询）与 additive 分页共用，SQL 字节与提取前逐字一致；请求值（query/枚举筛选/cursor/
  // limit）一律经 values.push 参数化。
  'MRP_POLICY_PROJECTION',
  'MRP_DEMAND_PROJECTION',
  'MRP_RUN_PROJECTION',
  'MRP_PROPOSAL_PROJECTION',
  // MFG-6（同批）：批次详情里需求快照查询的 FROM 片段（三条表的连接，代码内常量）——带与不带
  // 销售订单来源的两条固定语句共用；语句里只有 $1/$2 占位符，没有任何请求值。
  'DEMAND_SNAPSHOT_FROM',
  // FIN-1（财务域迁移，同 PRODUCTION_ORDER 先例）：应收行投影（legacy listOperationalPage
  // ('ar') 的 to_jsonb + 三键，同式，加 camelCase 加性键）与 FROM/JOIN 片段提取为模块常量，
  // 供 additive 分页（listArPage）与详情根行（findArOpenItem）复用；legacy listOperationalPage
  // 不动。请求值（state/search/query/from/to/minAmount/maxAmount/cursor/limit）一律经
  // values.push 参数化；片段本体只含代码内表/列名。
  'AR_ROW_PROJECTION',
  'AR_JOINS',
  'orderScope.sql', // FIN-1: recordScopeSql for the independently authorized sales-order join.
  // FIN-2: static row projections and joins for payment and reconciliation reads.
  'PAYMENT_PROJECTION',
  'PAYMENT_FROM',
  'RUN_PROJECTION',
  'RUN_FROM',
  // FIN-3: immutable SQL projections, priority expression and joins.
  'COLLECTION_EVIDENCE',
  'COLLECTION_FROM',
  'COLLECTION_CURRENT',
  'COLLECTION_CURRENT_JOIN',
  'COLLECTION_PRIORITY',
  // B2（TD-API-003）分页 keyset 游标片段：cursor 值一律经 values.push 参数化（$N），
  // 变量本体只含代码内表/列名与占位符；2026-11-18 随 18 端点分页批次登记。
  'keyset',
  // UI-M2（governance 左树右表）employees.list 可选组织过滤片段：组织 uuid 一律经
  // values.push 参数化（$N::uuid），变量本体为空串或参数化占位符；2026-11-19 登记。
  'orgFilter',
  // U3-PROC-2（供应链域迁移，同 orgFilter 先例）：RFQ 列表可选状态过滤片段：
  // 状态枚举值经 values.push 参数化（$N），变量本体为空串或 ' AND r.status=$2'
  // 参数化占位符；2026-11-23 登记。
  'statusClause',
  'alias',
  'anchor.scope',
  'a.scope',
  'typed',
  'depth',
  'fk',
  'table',
  'rootTable',
  'subjectTable',
  'versionTable',
  'parameter',
  'actorParameter',
  'companyParameter',
  'employeeAlias',
  'currency',
  'scope',
  'columns',
  'values',
  'predicate',
  'p',
  'shifted',
  'time',
]);
// ⑨ 存量值插值（Map）：历史直插值，显式带原因与到期批次，批次 1 scope-sql 收敛时消除
const GRANDFATHERED_VALUE_INTERPS = new Map([
  ['anchorId', { reason: '存量 scope 谓词直插锚点 UUID', due: '批次 1（scope-sql 收敛为 $N）' }],
  ['actorId', { reason: '存量 scope 谓词直插 actor UUID', due: '批次 1（scope-sql 收敛为 $N）' }],
  ['companyId', { reason: '存量 scope 谓词直插租户 UUID', due: '批次 1（scope-sql 收敛为 $N）' }],
]);

export function isAllowedSqlInterp(expr) {
  const e = expr.trim();
  // ① 占位符序号构造（参数 token 受限）
  const str = e.match(/^String\((.*)\)$/);
  if (str && PLACEHOLDER_ARG_RE.test(str[1].replace(/\s+/g, ' '))) return true;
  // ② SQL 片段组合（根受限）
  const frag = e.match(SQL_FRAGMENT_RE);
  if (frag && TRUSTED_FRAGMENT_ROOTS.has(e.split('.')[0])) return true;
  // ③ 片段调用式（函数名受限）
  if (SQL_CALL_FRAGMENT_RE.test(e)) return true;
  // ④ 子句拼接（根受限）
  const join = e.match(CLAUSE_JOIN_RE);
  if (join && TRUSTED_JOIN_ROOTS.has(e.split('.')[0])) return true;
  // ⑤⑥ 双字面量三元 / 门控清单
  if (LITERAL_TERNARY_RE.test(e) || GATED_LIST_RE.test(e)) return true;
  // ⑦ 枚举表索引（精确对受限）
  if (TRUSTED_ENUM_INDEXES.has(e)) return true;
  // ⑧ 枚举标识符
  return SQL_ENUM_NAMES.has(e);
}

export function sqlRawInputViolations(path, content) {
  const out = [];
  for (const tpl of content.matchAll(SQL_TEMPLATE_RE)) {
    if (!SQL_KEYWORD_RE.test(tpl[0])) continue;
    for (const m of tpl[0].matchAll(/\$\{([^}]*)\}/g)) {
      const expr = m[1].trim();
      if (isAllowedSqlInterp(expr)) continue;
      const gf = GRANDFATHERED_VALUE_INTERPS.get(expr);
      if (gf) {
        out.push({ rule: 'G3', path, expr: expr.slice(0, 60), grandfathered: true, ...gf });
        continue;
      }
      out.push({ rule: 'G3', path, expr: expr.slice(0, 60) });
    }
  }
  return out;
}

// G4：routes/ 目录的每个 defineRoute(...) 必须各自声明 validate（逐路由校验，非文件级）。
export function routeValidatorViolations(path, content) {
  const out = [];
  let idx = 0;
  while ((idx = content.indexOf('defineRoute(', idx)) !== -1) {
    let depth = 0;
    let end = -1;
    for (let i = idx + 'defineRoute'.length; i < Math.min(content.length, idx + 8000); i++) {
      if (content[i] === '(') depth++;
      else if (content[i] === ')') {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    const span = content.slice(idx, end === -1 ? Math.min(content.length, idx + 8000) : end + 1);
    if (!/\bvalidate\s*:/.test(span)) out.push({ rule: 'G4', path, route: span.slice(0, 60) });
    idx = end === -1 ? idx + 'defineRoute'.length : end;
  }
  return out;
}

function render(v) {
  const head = `[${v.rule}] ${v.path}${v.lines !== undefined ? `（${v.lines} 行）` : ''}${v.maxIndent !== undefined ? `（格式缩进 ${v.maxIndent} 层）` : ''}${v.maxDepth !== undefined ? `:${v.line}（AST嵌套 ${v.maxDepth} 层）` : ''}${v.expr !== undefined ? `（插值 \${${v.expr}}…）` : ''}`;
  if (v.rule === 'G1')
    return `${head} ${v.whitelisted ? `【白名单豁免】${v.reason}，到期：${v.due}` : `超过上限 ${MAX_FILE_LINES} 行。修复：按职责拆分文件；确属存量热点则在 scripts/analysis/structure-gate.mjs 的 SIZE_WHITELIST 登记豁免（必须含原因与到期批次，并在台账 TD 记录），禁止无豁免超限。`}`;
  if (v.rule === 'G2')
    return `${head} ${v.whitelisted ? `【白名单豁免】${v.reason ?? '随对应批次拆分消解'}${v.due ? `，到期：${v.due}` : ''}` : v.parseErrors?.length ? `AST解析失败：${v.parseErrors.join('; ')}。修复：先修复语法，不以残缺AST放行。` : `嵌套超过 ${MAX_NESTING} 层。修复：用早返回/卫语句压平，或将分支抽为函数。`}`;
  if (v.rule === 'G3')
    return v.grandfathered
      ? `${head} 【存量豁免】${v.reason}，到期：${v.due}`
      : `${head} SQL 模板串出现白名单之外的插值。修复：请求值一律改用参数化占位符（pg 的 $N，经 values.push 传参）；确属代码内枚举/SQL 片段组合，将其加入 structure-gate.mjs 的 SQL_ENUM_NAMES/结构模式并在提交说明登记理由；禁止把请求值先赋给白名单变量再拼入。`;
  if (v.rule === 'G5')
    return `${head} ${v.symbol ?? ''}${v.first ? `:${v.first}-${v.last}` : ''} ${v.whitelisted ? `【G5精确限期豁免】上限${v.maxLines}，${v.reason}，到期：${v.due}` : `${v.problem}。修复：先排除语法/扫描/表失配问题；按职责拆分完整函数，存量只能经独立授权登记精确有限表，不得加宽目录/文件豁免或自动续期。`}`;
  return `${head} defineRoute 路由缺少 validate 声明（逐路由校验）。修复：为该 defineRoute 增加 validate 字段（复用 apps/api/src/app.ts 的校验器）；无请求体的路由显式写 validate: null 并注释原因。`;
}

export function runChecks({ reportOnly = false } = {}) {
  const sourceFiles = [...walk('apps'), ...walk('packages')].filter(isSourceTs);
  const violations = [];
  for (const path of sourceFiles) {
    const content = readFileSync(path, 'utf8');
    const lines = content.split('\n').length;
    violations.push(...sizeViolations(path, lines));
    violations.push(
      ...(path.startsWith('apps/api/src/routes/') || isNewWebModule(path)
        ? routeNestingViolations(path, content)
        : nestingViolations(path, content)),
    );
    if (path.startsWith('apps/api/src/')) violations.push(...sqlRawInputViolations(path, content));
  }
  // G4：routes/ 目录当前可能不存在（批次 2 待命），单独扫描
  try {
    for (const path of walk('apps/api/src/routes')) {
      if (!path.endsWith('.ts') || path.endsWith('.test.ts')) continue;
      violations.push(...routeValidatorViolations(path, readFileSync(path, 'utf8')));
    }
  } catch {
    /* routes/ 不存在：G4 待命 */
  }
  violations.push(...scanFunctionLengths().violations);
  const soft = violations.filter(
    (v) =>
      ((v.rule === 'G1' || v.rule === 'G2') && (v.whitelisted || reportOnly)) ||
      (v.rule === 'G3' && v.grandfathered) ||
      (v.rule === 'G5' && v.whitelisted),
  );
  const hard = violations.filter((v) => !soft.includes(v));
  return { violations, hard, soft };
}

function main() {
  const reportOnly = process.argv.includes('--report');
  const { hard, soft } = runChecks({ reportOnly });
  const exempt = soft.filter((v) => v.rule !== 'G5' && (v.whitelisted || v.grandfathered)).length;
  const g5Exempt = soft.filter((v) => v.rule === 'G5').length;
  for (const v of soft)
    console.log(
      `[${v.rule === 'G3' ? '存量值插值豁免' : v.whitelisted ? '白名单豁免' : '诊断模式'}] ${render(v)}`,
    );
  if (hard.length > 0) {
    console.error(`structure-gate 失败：${hard.length} 个强制违规\n`);
    for (const v of hard) console.error(`  ${render(v)}\n`);
    process.exit(1);
  }
  console.log(
    `structure-gate 通过：强制违规 0；白名单豁免 ${exempt} 条（随批次移除）；G5精确限期豁免 ${g5Exempt} 条${reportOnly ? `；诊断模式未拦截 ${soft.length - exempt - g5Exempt} 条` : ''}`,
  );
}

if (
  process.argv[1] &&
  process.argv[1].endsWith('structure-gate.mjs') &&
  !process.argv.includes('--selftest')
) {
  main();
}
