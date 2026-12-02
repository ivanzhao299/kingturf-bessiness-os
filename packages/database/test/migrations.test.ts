import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertTestDatabaseTarget } from '../src/index.js';

describe('CI database target safety', () => {
  it('accepts only explicit loopback test databases', () => {
    expect(() => {
      assertTestDatabaseTarget('postgresql://user:pass@localhost:5432/kingturf_test', 'test');
    }).not.toThrow();
    expect(() => {
      assertTestDatabaseTarget('postgresql://user:pass@db.example.com/kingturf_test', 'test');
    }).toThrow(/Refusing CI database target/u);
    expect(() => {
      assertTestDatabaseTarget('postgresql://user:pass@localhost/kingturf', 'test');
    }).toThrow(/Refusing CI database target/u);
    expect(() => {
      assertTestDatabaseTarget('postgresql://user:pass@localhost/kingturf_test', 'production');
    }).toThrow(/Refusing CI database target/u);
  });
});

describe('manufactured roll sales-line provenance migration', () => {
  it('0094 stores one immutable exact roll-to-line allocation and requires downstream shipment to preserve it', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0094_production_roll_line_allocations.sql'),
      'utf8',
    );
    expect(sql).toContain('CREATE TABLE production_roll_line_allocations');
    expect(sql).toContain('UNIQUE (tenant_id, production_roll_id)');
    expect(sql).toContain('FOR UPDATE');
    expect(sql).toContain('roll.quantity<>NEW.allocated_quantity');
    expect(sql).toContain('exceeds remaining sales line quantity');
    expect(sql).toContain('production roll sales-line allocation is immutable');
    expect(sql).toContain(
      'shipment request must preserve the production roll sales-line allocation',
    );
  });
});

describe('MRP procurement suggestion line allocation migration', () => {
  it('0095 reserves concurrent PO capacity by source sales line and preserves short-close releases', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0095_purchase_proposal_line_allocations.sql'),
      'utf8',
    );
    expect(sql).toContain('CREATE TABLE purchase_order_line_mrp_allocations');
    expect(sql).toContain('CREATE TABLE purchase_order_line_mrp_releases');
    expect(sql).toContain('FOR UPDATE');
    expect(sql).toContain('purchase orders exceed the source MRP demand allocation');
    expect(sql).toContain(
      'purchase order capacity release exceeds the unreceived source allocation',
    );
    expect(sql).toContain(
      'purchase order lines referencing an MRP proposal require source allocations',
    );
    expect(sql).toContain('CREATE VIEW purchase_order_mrp_source_allocations');
    expect(sql).toContain('purchase_order_line_mrp_allocation_immutable');
    expect(sql).toContain('purchase_order_line_mrp_release_immutable');
  });
});

describe('posted shipment quality reinspection migration', () => {
  it('0096 opens an immutable reinspection quarantine only for a posted undeparted shipment and gates dispatch on current quality', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0096_posted_shipment_quality_reinspection.sql'),
      'utf8',
    );
    expect(sql).toContain("CHECK (inspection_purpose IN ('INITIAL', 'REINSPECTION'))");
    expect(sql).toContain('CREATE FUNCTION shipment_credit_is_current');
    expect(sql).toContain(
      "shipment_credit_is_current(c.effective_status='APPROVED',c.valid_until,now())",
    );
    expect(sql).toContain("purpose<>'REINSPECTION'");
    expect(sql).toContain("wis.state='POSTED'");
    expect(sql).toContain("ss.state='CONFIRMED'");
    expect(sql).toContain("se.state IN ('DISPATCHED','IN_TRANSIT','DELIVERED')");
    expect(sql).toContain("quality_state IS DISTINCT FROM 'RELEASED'");
    expect(sql).toContain("RAISE EXCEPTION 'shipment roll quality is not released'");
    expect(sql).toContain("line_gate->>'contractOk' IS DISTINCT FROM 'true'");
    expect(sql).toContain("line_gate->>'productionOk' IS DISTINCT FROM 'true'");
    expect(sql).toContain("line_gate->>'costOk' IS DISTINCT FROM 'true'");
    expect(sql).toContain("line_gate->>'creditOk' IS DISTINCT FROM 'true'");
    expect(sql).toContain("line_gate->>'overdueOk' IS DISTINCT FROM 'true'");
    expect(sql).toContain("line_gate->>'lineOk' IS DISTINCT FROM 'true'");
    expect(sql).toContain('shipment dispatch source assignment changed');
    expect(sql).toContain(
      'pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text||lot_key::text,0))',
    );
    expect(sql).not.toMatch(
      /UPDATE\s+(quality_inspections|inventory_lot_quality_events|shipments)\s/iu,
    );
  });
});

describe('MRP run BOM snapshot migration', () => {
  it('0100 stores one tenant-scoped snapshot row per run and guards draft-only insertion and immutability', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0100_mrp_run_bom_snapshots.sql'),
      'utf8',
    );
    expect(sql).toContain('CREATE TABLE mrp_run_bom_snapshots');
    expect(sql).toContain("CHECK(jsonb_typeof(bom_versions)='array')");
    expect(sql).toContain('PRIMARY KEY(tenant_id,mrp_run_id)');
    expect(sql).toContain('FOREIGN KEY(mrp_run_id,tenant_id) REFERENCES mrp_runs(id,tenant_id)');
    expect(sql).toContain('CREATE FUNCTION guard_mrp_run_bom_snapshot');
    expect(sql).toContain("run_state IS DISTINCT FROM 'DRAFT'");
    expect(sql).toContain("RAISE EXCEPTION 'MRP BOM snapshot is immutable'");
    expect(sql).toContain('BEFORE INSERT OR UPDATE OR DELETE ON mrp_run_bom_snapshots');
  });
});

describe('identity and authorization migration', () => {
  it('0074 creates tenant settings with immutable published versions (D5)', async () => {
    const sql = await readFile(join(process.cwd(), 'migrations/0074_tenant_settings.sql'), 'utf8');
    expect(sql).toContain('CREATE TABLE tenant_settings (');
    expect(sql).toContain('CREATE TABLE tenant_setting_versions (');
    expect(sql).toContain("RAISE EXCEPTION 'published tenant setting versions are immutable'");
    expect(sql).toContain('tenant-setting:read');
    expect(sql).toContain('tenant-setting:manage');
    expect(sql).not.toMatch(
      /INSERT INTO tenant_setting_versions|UPDATE tenant_settings SET|DROP TABLE/iu,
    );
  });

  it('0075 adds only the persistent login lockout columns (A-F2a)', async () => {
    const sql = await readFile(join(process.cwd(), 'migrations/0075_login_lockout.sql'), 'utf8');
    expect(sql).toContain('ADD COLUMN failed_attempts integer NOT NULL DEFAULT 0');
    expect(sql).toContain('ADD COLUMN locked_until timestamptz');
    expect(sql).not.toMatch(/DROP|UPDATE |DELETE |ALTER COLUMN|CREATE (TABLE|INDEX)/iu);
  });

  // TD-WF-003（WF-A）：迁移 0076 只重定义询价单更新守卫。静态钉定语句形状——不改类型、
  // 表、触发器与数据；草稿分支三项检查与 0038 逐字一致（真库行为见
  // apps/api/test/rfq-close-postgres.integration.test.ts）。
  it('0076 only redefines the RFQ update guard so an issued RFQ can be cancelled (TD-WF-003)', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0076_rfq_close_transition.sql'),
      'utf8',
    );
    const statements = sql
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n')
      .trimStart();
    expect(statements).toMatch(/^CREATE OR REPLACE FUNCTION guard_rfq_update\(\)/u);
    expect(statements).toContain(
      "(to_jsonb(NEW)-'status') IS DISTINCT FROM (to_jsonb(OLD)-'status')",
    );
    expect(statements).toContain(
      "IF NEW.status<>'CANCELLED' THEN RAISE EXCEPTION 'issued RFQ can only be cancelled'",
    );
    expect(statements).toContain("RAISE EXCEPTION 'cancelled RFQ is immutable'");
    const legacy = await readFile(
      join(process.cwd(), 'migrations/0038_procurement_inventory_integrity.sql'),
      'utf8',
    );
    for (const invariant of [
      "IF NEW.status NOT IN('ISSUED','CANCELLED') THEN RAISE EXCEPTION 'draft RFQ can only be issued or cancelled'; END IF;",
      "IF (to_jsonb(NEW)-'status'-'issued_at') IS DISTINCT FROM (to_jsonb(OLD)-'status'-'issued_at') THEN RAISE EXCEPTION 'RFQ issue cannot alter content'; END IF;",
      "RAISE EXCEPTION 'RFQ issue requires timestamp and lines';",
    ]) {
      expect(statements).toContain(invariant);
      expect(legacy).toContain(invariant);
    }
    expect(statements).not.toMatch(
      /ALTER\s+TYPE|ADD\s+VALUE|CREATE\s+TYPE|DROP\s|ALTER\s+TABLE|UPDATE\s|DELETE\s|CREATE\s+TRIGGER/iu,
    );
    expect(statements).not.toContain('CLOSED');
  });

  // TD-PROC-001（PROC-5）：迁移 0077 只重定义采购单更新守卫，而且恰好只放开一条规则。这里做
  // 机械比对：去掉注释后的 0077 全文 = 0038 里 guard_purchase_order_update 的原定义，把
  // 「CREATE FUNCTION」换成「CREATE OR REPLACE FUNCTION」、给 PARTIALLY_RECEIVED 那一条的
  // 目标列表加上 PARTIALLY_RECEIVED 之后的结果——其余每个字节都相同（真库行为见
  // apps/api/test/po-partial-receipt-postgres.integration.test.ts）。
  it('0077 is the 0038 purchase order guard with exactly one relaxed rule (TD-PROC-001)', async () => {
    const read = (name: string) => readFile(join(process.cwd(), 'migrations', name), 'utf8');
    const statements = (await read('0077_po_partial_receipt_transition.sql'))
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n')
      .trim();
    const legacy = await read('0038_procurement_inventory_integrity.sql');
    const definition = /CREATE FUNCTION guard_purchase_order_update\(\)[\s\S]*?END \$\$;/u.exec(
      legacy,
    )?.[0];
    if (!definition) throw new Error('0038 guard_purchase_order_update definition not found');
    const relaxed =
      "IF OLD.status='PARTIALLY_RECEIVED' AND NEW.status NOT IN('PARTIALLY_RECEIVED','RECEIVED','CANCELLED') THEN RAISE EXCEPTION 'partially received purchase order has invalid transition'; END IF;";
    const original = relaxed.replace("'PARTIALLY_RECEIVED','RECEIVED'", "'RECEIVED'");
    // 被放开的那一条在 0038 的原定义里恰好出现一次（替换不会落空，也不会多改）。
    expect(definition.split(original)).toHaveLength(2);
    expect(statements).toBe(
      definition
        .replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION')
        .replace(original, relaxed),
    );
    // 没有别的语句：不改类型、表、触发器与数据。
    expect(statements.match(/CREATE OR REPLACE FUNCTION/gu)).toHaveLength(1);
    expect(statements).not.toMatch(
      /ALTER\s+TYPE|ADD\s+VALUE|CREATE\s+TYPE|DROP\s|ALTER\s+TABLE|UPDATE\s|DELETE\s|CREATE\s+TRIGGER/iu,
    );
  });

  // MG2（TD-MFG-014）：迁移 0078 给「已发布版本的子行不可变」守卫加上 INSERT 分支，并把三个
  // 冻结触发器改成 BEFORE INSERT OR UPDATE OR DELETE。机械比对：去掉注释后的 0078 全文 =
  // 0036 里 protect_published_manufacturing_child 的原定义（CREATE FUNCTION 换成
  // CREATE OR REPLACE FUNCTION，并在 BEGIN 之后插入唯一的 INSERT 分支）+ 六条触发器重建
  // 语句——其余每个字节都相同，UPDATE / DELETE 分支逐字不变（真库行为见
  // apps/api/test/manufacturing-published-child-postgres.integration.test.ts）。
  it('0078 is the 0036 child guard with exactly one added INSERT branch (TD-MFG-014)', async () => {
    const read = (name: string) => readFile(join(process.cwd(), 'migrations', name), 'utf8');
    const statements = (await read('0078_manufacturing_published_child_insert_guard.sql'))
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n')
      .trim();
    const legacy = await read('0036_manufacturing_master_data.sql');
    const definition =
      /CREATE FUNCTION protect_published_manufacturing_child\(\)[\s\S]*?END \$\$;/u.exec(
        legacy,
      )?.[0];
    if (!definition) throw new Error('0036 child guard definition not found');
    const anchor = 'DECLARE published boolean;\nBEGIN\n';
    // 锚点在原定义里恰好出现一次（替换不会落空，也不会多改）。
    expect(definition.split(anchor)).toHaveLength(2);
    const insertBranch = [
      "  IF TG_OP='INSERT' THEN",
      "    IF TG_TABLE_NAME='manufacturing_bom_lines' THEN SELECT v.status='PUBLISHED' INTO published FROM manufacturing_bom_versions v WHERE v.id=NEW.bom_version_id AND v.tenant_id=NEW.tenant_id FOR SHARE;",
      "    ELSIF TG_TABLE_NAME='manufacturing_bom_substitutes' THEN SELECT v.status='PUBLISHED' INTO published FROM manufacturing_bom_lines l JOIN manufacturing_bom_versions v ON v.id=l.bom_version_id AND v.tenant_id=l.tenant_id WHERE l.id=NEW.bom_line_id AND l.tenant_id=NEW.tenant_id FOR SHARE OF v;",
      "    ELSE SELECT v.status='PUBLISHED' INTO published FROM manufacturing_routing_versions v WHERE v.id=NEW.routing_version_id AND v.tenant_id=NEW.tenant_id FOR SHARE; END IF;",
      "    IF published THEN RAISE EXCEPTION 'published manufacturing versions are immutable, child rows cannot be added, continue with a new draft version instead'; END IF;",
      '    RETURN NEW;',
      '  END IF;',
    ].join('\n');
    const function0078 = definition
      .replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION')
      .replace(anchor, `${anchor}${insertBranch}\n`);
    const triggers = (
      [
        ['manufacturing_bom_line_frozen', 'manufacturing_bom_lines'],
        ['manufacturing_bom_substitute_frozen', 'manufacturing_bom_substitutes'],
        ['manufacturing_routing_operation_frozen', 'manufacturing_routing_operations'],
      ] as const
    )
      .flatMap(([trigger, table]) => [
        `DROP TRIGGER ${trigger} ON ${table};`,
        `CREATE TRIGGER ${trigger} BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION protect_published_manufacturing_child();`,
      ])
      .join('\n');
    expect(statements).toBe(`${function0078}\n${triggers}`);
    // 没有别的语句：只重建这三个触发器，不改表、类型、发布守卫与数据。
    expect(statements.match(/CREATE OR REPLACE FUNCTION/gu)).toHaveLength(1);
    expect(statements).not.toMatch(
      /ALTER\s+TYPE|ADD\s+VALUE|CREATE\s+TYPE|DROP\s+TABLE|DROP\s+FUNCTION|DROP\s+TYPE|ALTER\s+TABLE|\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b|\bINSERT\s+INTO\b|validate_manufacturing_publish/iu,
    );
    expect(statements.match(/^CREATE TRIGGER /gmu)).toHaveLength(3);
    expect(statements.match(/^DROP TRIGGER /gmu)).toHaveLength(3);
  });

  // MG2（TD-MFG-015）：迁移 0079 只重定义发布守卫的 BOM 分支：组件必须全部已发布（与替代料
  // 一致）。机械比对：去掉注释后的 0079 全文 = 0036 里 validate_manufacturing_publish 的原定义，
  // 把 CREATE FUNCTION 换成 CREATE OR REPLACE FUNCTION、把「至少一个组件已发布」那一条换成
  // 「没有组件 / 有未发布的组件」两条之后的结果——其余每个字节都相同（真库行为见
  // apps/api/test/bom-publish-components-postgres.integration.test.ts）。
  it('0079 is the 0036 publish guard with only the BOM component rule changed (TD-MFG-015)', async () => {
    const read = (name: string) => readFile(join(process.cwd(), 'migrations', name), 'utf8');
    const statements = (await read('0079_bom_requires_published_components.sql'))
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('--'))
      .join('\n')
      .trim();
    const legacy = await read('0036_manufacturing_master_data.sql');
    const definition = /CREATE FUNCTION validate_manufacturing_publish\(\)[\s\S]*?END \$\$;/u.exec(
      legacy,
    )?.[0];
    if (!definition) throw new Error('0036 publish guard definition not found');
    const previous =
      "       OR NOT EXISTS(SELECT 1 FROM manufacturing_bom_lines l JOIN manufacturing_item_versions iv ON iv.id=l.component_item_version_id AND iv.tenant_id=l.tenant_id WHERE l.bom_version_id=NEW.id AND l.tenant_id=NEW.tenant_id AND iv.status='PUBLISHED')\n";
    const current = [
      '       OR NOT EXISTS(SELECT 1 FROM manufacturing_bom_lines l WHERE l.bom_version_id=NEW.id AND l.tenant_id=NEW.tenant_id)',
      "       OR EXISTS(SELECT 1 FROM manufacturing_bom_lines l JOIN manufacturing_item_versions iv ON iv.id=l.component_item_version_id AND iv.tenant_id=l.tenant_id WHERE l.bom_version_id=NEW.id AND l.tenant_id=NEW.tenant_id AND iv.status<>'PUBLISHED')",
      '',
    ].join('\n');
    // 被替换的那一条在 0036 的原定义里恰好出现一次（替换不会落空，也不会多改）。
    expect(definition.split(previous)).toHaveLength(2);
    expect(statements).toBe(
      definition
        .replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION')
        .replace(previous, current),
    );
    // 没有别的语句：不改类型、表、触发器与数据。
    expect(statements.match(/CREATE OR REPLACE FUNCTION/gu)).toHaveLength(1);
    expect(statements).not.toMatch(
      /ALTER\s+TYPE|ADD\s+VALUE|CREATE\s+TYPE|DROP\s|ALTER\s+TABLE|\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b|\bINSERT\s+INTO\b|CREATE\s+TRIGGER/iu,
    );
  });

  it('0073 adds only the must-change flag column (A1)', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0073_credential_must_change.sql'),
      'utf8',
    );
    expect(sql).toContain('ADD COLUMN must_change_password boolean NOT NULL DEFAULT false');
    expect(sql).not.toMatch(/DROP|UPDATE |DELETE |ALTER COLUMN/iu);
  });

  it('adds E11-E17 only after 0025 with immutable exact-pin ledgers', async () => {
    const files = (await import('node:fs/promises')).readdir(join(process.cwd(), 'migrations'));
    const ordered = (await files).filter((name) => name.endsWith('.sql')).sort();
    expect(ordered[81]).toBe('0082_tenant_setting_publish_receipt.sql');
    expect(ordered[82]).toBe('0083_financial_credit_projection_guards.sql');
    const sql = await readFile(
      join(process.cwd(), 'migrations/0026_quote_to_cash_immutable_ledger.sql'),
      'utf8',
    );
    for (const table of [
      'credit_limits',
      'credit_exposure_snapshots',
      'credit_decisions',
      'credit_approvals',
      'contract_revisions',
      'contract_signature_evidence',
      'sales_orders',
      'ar_documents',
      'ar_open_items',
      'bank_payments',
      'reconciliation_runs',
      'allocation_entries',
    ])
      expect(sql).toContain(`CREATE TABLE ${table}`);
    expect(sql).toContain('order commercial graph is stale, unapproved, unsigned, or inconsistent');
    expect(sql).toContain('credit_decision_requires_evidence');
    expect(sql).toContain('effective_credit_decisions');
    expect(sql).toContain('allocation exceeds remaining balance');
    expect(sql).toContain('CREATE VIEW ar_open_item_balances');
    expect(sql).toContain('protect_commercial_frozen_row');
    expect(sql).not.toMatch(/ALTER TABLE (quote_revisions|quote_issued_snapshots)/u);
    const repair = await readFile(
      join(process.cwd(), 'migrations/0027_quote_to_cash_governance_repairs.sql'),
      'utf8',
    );
    expect(repair).toContain('credit approval requires a current pending decision');
    expect(repair).toContain(
      'contract revision is inconsistent with its customer opportunity quote',
    );
    expect(repair).toContain('AR document is inconsistent with its sales order');
    expect(repair).toContain('sales order lines must exactly equal the pinned order total');
    const triggerRepair = await readFile(
      join(process.cwd(), 'migrations/0030_qtc_order_trigger_alias_repair.sql'),
      'utf8',
    );
    expect(triggerRepair).toContain('JOIN quotes quote_root');
    expect(triggerRepair).toContain("IF TG_TABLE_NAME='sales_orders' THEN");
    expect(triggerRepair).not.toContain('JOIN quotes q ON');
  });

  it('adds an idempotent website inquiry intake linked to CRM leads', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0068_website_lead_ingest.sql'),
      'utf8',
    );
    expect(sql).toContain('CREATE TABLE website_lead_ingests');
    expect(sql).toContain('FOREIGN KEY(lead_id,tenant_id) REFERENCES leads(id,tenant_id)');
    expect(sql).toContain('UNIQUE(tenant_id,external_ref)');
    expect(sql).toContain('UNIQUE(lead_id,tenant_id)');
    expect(sql).toContain('project_brief text');
  });

  it('adds specification cost matrices with adjustable sourced factors and immutable calculations', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0065_cost_model_matrix.sql'),
      'utf8',
    );
    for (const table of [
      'cost_specification_models',
      'cost_specification_factors',
      'cost_matrix_calculations',
    ])
      expect(sql).toContain(`CREATE TABLE ${table}`);
    expect(sql).toContain("source_type IN('MANUAL','PURCHASE_ORDER','SUPPLIER_QUOTE')");
    expect(sql).toContain("pricing_mode IN('TAX_INCLUSIVE','TAX_EXCLUSIVE')");
    expect(sql).toContain("'cost-matrix:calculate'");
  });

  it('seeds common artificial-turf specification cost presets', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0066_cost_model_presets.sql'),
      'utf8',
    );
    for (const preset of [
      'PRESET-LANDSCAPE-20',
      'PRESET-FOOTBALL-50',
      'PRESET-FOOTBALL-NONINFILL-30',
      'PRESET-HOCKEY-13',
      'PRESET-TENNIS-12',
      'PRESET-GOLF-10',
      'PRESET-PLAYGROUND-25',
      'PRESET-PET-30',
    ])
      expect(sql).toContain(preset);
    for (const factor of [
      'YARN',
      'PRIMARY-BACKING',
      'COATING',
      'DIRECT-LABOR',
      'DIRECT-ENERGY',
      'FIXED-RESERVE',
      'MARKETING-RESERVE',
    ])
      expect(sql).toContain(`'${factor}'`);
    expect(sql).toContain("'costBasis','每平方米成品'");
  });

  it('repairs cost matrix permissions for production administrators and cost analysts', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0067_cost_matrix_role_grants.sql'),
      'utf8',
    );
    expect(sql).toContain("'KT_COST_ANALYST','cost-matrix:read'");
    expect(sql).toContain("'KT_COST_ANALYST','cost-matrix:manage'");
    expect(sql).toContain("'KT_COST_ANALYST','cost-matrix:calculate'");
    expect(sql).toContain("ARRAY['SUPER_ADMIN','SYSTEM_ADMIN','KT_COST_ANALYST']");
    expect(sql).toContain('INSERT INTO atomic_role_template_permissions');
    expect(sql).toContain("ARRAY['COMPANY']::data_scope[]");
    expect(sql).toContain('ON CONFLICT(role_id,permission_id) DO UPDATE');
  });

  it('adds governed non-zero price baselines and quote linkage for cost matrices', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0069_cost_matrix_price_governance.sql'),
      'utf8',
    );
    expect(sql).toContain("'MARKET_REFERENCE','INTERNAL_BENCHMARK'");
    expect(sql).toContain("WHEN 'YARN' THEN 8.60");
    expect(sql).toContain("WHEN 'DIRECT-LABOR' THEN 40.37");
    expect(sql).toContain("WHEN 'DIRECT-ENERGY' THEN 0.83");
    expect(sql).toContain('price_source_reference');
    expect(sql).toContain('cost_decision_id uuid');
    expect(sql).toContain('cost_matrix_calculations_quote_link_check');
    expect(sql).toContain('f.manual_unit_price_tax_inclusive=0');
    expect(sql).toContain("'system-baseline-2026-08-28-'||specification_model_id::text");
    expect(sql).toContain('HAVING sum(f.quantity*f.manual_unit_price_tax_inclusive)>0');
  });

  it('adds governed document translation, delivery connectors, and administrator-only audit', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0070_business_document_communications.sql'),
      'utf8',
    );
    for (const table of [
      'business_document_connectors',
      'business_document_translations',
      'business_document_dispatches',
      'business_document_dispatch_attempts',
    ])
      expect(sql).toContain(`CREATE TABLE ${table}`);
    for (const channel of [
      'EMAIL',
      'WECHAT_WORK',
      'WHATSAPP_BUSINESS',
      'MICROSOFT_TEAMS',
      'TELEGRAM',
      'LINE',
      'TRANSLATION',
    ])
      expect(sql).toContain(`'${channel}'`);
    expect(sql).toContain("secret_reference ~ '^KINGTURF_CONNECTOR_");
    expect(sql).toContain("'business-document:send'");
    expect(sql).toContain("'business-document:translate'");
    expect(sql).toContain("'business-document:configure'");
    expect(sql).toContain("'business-document:audit'");
    expect(sql).toContain("r.code=ANY(ARRAY['SUPER_ADMIN','SYSTEM_ADMIN'])");
    expect(sql).not.toContain("('KT_SYSTEM_AUDITOR','business-document:audit')");
  });

  it('adds purchase and sales contract upload OCR review and signing evidence', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0061_contract_document_lifecycle.sql'),
      'utf8',
    );
    for (const table of [
      'contract_documents',
      'contract_ocr_events',
      'contract_signature_envelopes',
      'contract_signature_signers',
      'contract_signature_events',
    ])
      expect(sql).toContain(`CREATE TABLE ${table}`);
    expect(sql).toContain('business_type contract_business_type');
    expect(sql).toContain("'contract-ocr:review'");
    expect(sql).toContain("'contract-signature:confirm'");
    expect(sql).toContain('UNIQUE(tenant_id,provider_event_id)');
  });

  it('splits IAM administration into atomic duties and indexes audit review paths', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0062_atomic_iam_administration.sql'),
      'utf8',
    );
    for (const capability of [
      'identity:manage',
      'role:manage',
      'permission:manage',
      'role-assignment:manage',
      'data-scope:manage',
    ])
      expect(sql).toContain(`'${capability}'`);
    expect(sql).toContain('audit_events_tenant_time_desc_idx');
    expect(sql).toContain("('KT_SYSTEM_AUDITOR','identity:read')");
  });
  it('adds immutable shipment gates, separated exception approval, tracking, and proof of delivery', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0050_shipment_release_logistics_pod.sql'),
      'utf8',
    );
    for (const table of [
      'shipment_release_requests',
      'shipment_release_events',
      'shipments',
      'shipment_events',
    ])
      expect(sql).toContain(`CREATE TABLE ${table}`);
    expect(sql).toContain('shipment requester cannot approve own exception');
    expect(sql).toContain('shipment gate snapshot does not match server evidence');
    expect(sql).toContain('release initial state must match gate failures');
    expect(sql).toContain('shipment requires released gate');
    expect(sql).toContain('delivery requires receiver, timestamp, and proof reference');
    expect(sql).toContain('shipment evidence is immutable');
    expect(sql).toContain('KT_SHIPMENT_EXCEPTION_APPROVER');
    const compatibility = await readFile(
      join(process.cwd(), 'migrations/0051_shipment_sales_order_source_compatibility.sql'),
      'utf8',
    );
    expect(compatibility).toContain("d.source_type IN('SALES_ORDER','SALES-ORDER')");
  });
  it('adds immutable actual manufacturing cost, variance, approval, and close gates', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0048_actual_manufacturing_cost.sql'),
      'utf8',
    );
    for (const table of [
      'production_cost_policies',
      'production_cost_policy_material_rates',
      'production_cost_runs',
      'production_cost_run_events',
    ])
      expect(sql).toContain(`CREATE TABLE ${table}`);
    expect(sql).toContain('cost run calculator cannot approve or reject own calculation');
    expect(sql).toContain('production order close requires approved actual manufacturing cost');
    expect(sql).toContain('KT_MANUFACTURING_COST_ACCOUNTANT');
    expect(sql).toContain('KT_MANUFACTURING_COST_APPROVER');
    expect(sql).toContain('manufacturing cost evidence is immutable');
    const adminGrantRepair = await readFile(
      join(process.cwd(), 'migrations/0049_manufacturing_cost_admin_grants.sql'),
      'utf8',
    );
    expect(adminGrantRepair).toContain("ARRAY['SUPER_ADMIN','SYSTEM_ADMIN']");
    expect(adminGrantRepair).toContain("'manufacturing-cost:approve'");
    expect(adminGrantRepair).toContain("'COMPANY'::data_scope");
  });
  it('freezes the production BOM and appends controlled actual-cost revisions', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0086_frozen_bom_and_cost_revisions.sql'),
      'utf8',
    );
    expect(sql).toContain('ADD COLUMN bom_version_id uuid');
    expect(sql).toContain('production_cost_runs_order_revision_unique');
    expect(sql).toContain('production_cost_runs_one_successor');
    expect(sql).toContain('CREATE VIEW production_cost_current_runs AS');
    expect(sql).toContain('only the rejected current manufacturing cost run may be revised');
    expect(sql).toContain('approved current actual manufacturing cost');
    const functionSource = (source: string, name: string) => {
      const match = new RegExp(
        `CREATE (?:OR REPLACE )?FUNCTION ${name}\\(\\)[\\s\\S]*?\\$\\$;`,
      ).exec(source);
      if (!match) throw new Error(`Missing migration function ${name}`);
      return match[0];
    };
    const migration0072 = await readFile(
      join(process.cwd(), 'migrations/0072_production_return_guards.sql'),
      'utf8',
    );
    const originalExecutionGuard = functionSource(
      migration0072,
      'validate_production_execution_entry',
    );
    const executionGuardReplacement = `    SELECT o.bom_version_id INTO frozen_bom FROM production_orders o
    WHERE o.tenant_id=NEW.tenant_id AND o.id=NEW.production_order_id;
    IF frozen_bom IS NOT NULL THEN
      SELECT EXISTS(
        SELECT 1 FROM manufacturing_bom_lines l
        WHERE l.tenant_id=NEW.tenant_id AND l.bom_version_id=frozen_bom
          AND l.component_item_version_id=NEW.item_version_id
      ) INTO bom_component;
    ELSE
      SELECT EXISTS(
        SELECT 1
        FROM production_orders o
        JOIN manufacturing_bom_versions b
          ON b.tenant_id=o.tenant_id AND b.product_item_version_id=o.item_version_id AND b.status='PUBLISHED'
        JOIN manufacturing_bom_lines l
          ON l.tenant_id=b.tenant_id AND l.bom_version_id=b.id
        WHERE o.tenant_id=NEW.tenant_id AND o.id=NEW.production_order_id
          AND l.component_item_version_id=NEW.item_version_id
      ) INTO bom_component;
    END IF;`;
    const oldExecutionQuery = `    SELECT EXISTS(
      SELECT 1
      FROM production_orders o
      JOIN manufacturing_bom_versions b
        ON b.tenant_id=o.tenant_id AND b.product_item_version_id=o.item_version_id AND b.status='PUBLISHED'
      JOIN manufacturing_bom_lines l
        ON l.tenant_id=b.tenant_id AND l.bom_version_id=b.id
      WHERE o.tenant_id=NEW.tenant_id AND o.id=NEW.production_order_id
        AND l.component_item_version_id=NEW.item_version_id
    ) INTO bom_component;`;
    expect(functionSource(sql, 'validate_production_execution_entry')).toBe(
      originalExecutionGuard
        .replace('  bom_component boolean;\n', '  bom_component boolean;\n  frozen_bom uuid;\n')
        .replace(oldExecutionQuery, executionGuardReplacement),
    );
    const migration0048 = await readFile(
      join(process.cwd(), 'migrations/0048_actual_manufacturing_cost.sql'),
      'utf8',
    );
    const originalCostGuard = functionSource(migration0048, 'validate_production_cost_run');
    const frozenRateCheck = `  SELECT bom_version_id INTO frozen_bom FROM production_orders WHERE tenant_id=NEW.tenant_id AND id=NEW.production_order_id;
  IF frozen_bom IS NOT NULL THEN
    SELECT count(*) INTO missing FROM manufacturing_bom_lines l JOIN manufacturing_bom_versions b ON b.id=l.bom_version_id AND b.tenant_id=l.tenant_id
    WHERE b.tenant_id=NEW.tenant_id AND b.id=frozen_bom
    AND NOT EXISTS(SELECT 1 FROM production_cost_policy_material_rates x WHERE x.tenant_id=NEW.tenant_id AND x.policy_id=NEW.policy_id AND x.item_version_id=l.component_item_version_id);
  ELSE
    SELECT count(*) INTO missing FROM manufacturing_bom_lines l JOIN manufacturing_bom_versions b ON b.id=l.bom_version_id AND b.tenant_id=l.tenant_id
    WHERE b.tenant_id=NEW.tenant_id AND b.product_item_version_id=(SELECT item_version_id FROM production_orders WHERE tenant_id=NEW.tenant_id AND id=NEW.production_order_id)
    AND b.status='PUBLISHED' AND NOT EXISTS(SELECT 1 FROM production_cost_policy_material_rates x WHERE x.tenant_id=NEW.tenant_id AND x.policy_id=NEW.policy_id AND x.item_version_id=l.component_item_version_id);
  END IF;
  IF missing>0 THEN RAISE EXCEPTION 'manufacturing cost policy is missing BOM material rates'; END IF; RETURN NEW;`;
    const oldRateCheck = `  SELECT count(*) INTO missing FROM manufacturing_bom_lines l JOIN manufacturing_bom_versions b ON b.id=l.bom_version_id AND b.tenant_id=l.tenant_id
  WHERE b.tenant_id=NEW.tenant_id AND b.product_item_version_id=(SELECT item_version_id FROM production_orders WHERE tenant_id=NEW.tenant_id AND id=NEW.production_order_id)
  AND b.status='PUBLISHED' AND NOT EXISTS(SELECT 1 FROM production_cost_policy_material_rates x WHERE x.tenant_id=NEW.tenant_id AND x.policy_id=NEW.policy_id AND x.item_version_id=l.component_item_version_id);
  IF missing>0 THEN RAISE EXCEPTION 'manufacturing cost policy is missing BOM material rates'; END IF; RETURN NEW;`;
    expect(functionSource(sql, 'validate_production_cost_run')).toBe(
      originalCostGuard
        .replace(
          'DECLARE order_state production_order_state; missing integer; BEGIN',
          'DECLARE order_state production_order_state; frozen_bom uuid; missing integer; BEGIN',
        )
        .replace(oldRateCheck, frozenRateCheck)
        .replace(
          'CREATE FUNCTION validate_production_cost_run()',
          'CREATE OR REPLACE FUNCTION validate_production_cost_run()',
        ),
    );
  });
  it('adds atomic company roles with explicit segregation of critical duties', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0046_atomic_business_role_catalog.sql'),
      'utf8',
    );
    for (const role of [
      'KT_QUOTE_EDITOR',
      'KT_QUOTE_APPROVER',
      'KT_QUOTE_ISSUER',
      'KT_CREDIT_ANALYST',
      'KT_CREDIT_APPROVER',
      'KT_QUALITY_INSPECTOR',
      'KT_QUALITY_MANAGER',
      'KT_IAM_ADMIN',
      'KT_SYSTEM_AUDITOR',
    ])
      expect(sql).toContain(`('${role}'`);
    expect(sql).toContain("('KT_QUOTE_EDITOR','quote:create')");
    expect(sql).not.toContain("('KT_QUOTE_EDITOR','quote:approve')");
    expect(sql).not.toContain("('KT_QUOTE_APPROVER','quote:create')");
    expect(sql).toContain("('KT_CREDIT_ANALYST','credit:evaluate')");
    expect(sql).not.toContain("('KT_CREDIT_ANALYST','credit:approve')");
    expect(sql).toContain("('KT_QUALITY_INSPECTOR','quality:inspect')");
    expect(sql).not.toContain("('KT_QUALITY_INSPECTOR','quality:disposition')");
    expect(sql).toContain("ARRAY['COMPANY']::data_scope[]");
    expect(sql).not.toMatch(
      /KT_(SYSTEM_AUDITOR|EXECUTIVE_VIEWER)'\s*,\s*'[^']+:(manage|create|update|approve|issue|sign|post|pay|move|inspect|disposition)'/u,
    );
  });
  it('enforces critical atomic-role conflicts in PostgreSQL', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0047_atomic_role_segregation_guards.sql'),
      'utf8',
    );
    expect(sql).toContain('CREATE TABLE atomic_role_conflicts');
    expect(sql).toContain('CREATE TRIGGER employee_role_assignments_segregation');
    expect(sql).toContain('segregation of duties conflict');
    for (const conflict of [
      'KT_QUOTE_APPROVER',
      'KT_CREDIT_ANALYST',
      'KT_CASHIER',
      'KT_QUALITY_INSPECTOR',
    ])
      expect(sql).toContain(conflict);
  });
  it('uses effective quality disposition for planning, inventory, and production', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0044_quality_inventory_integration.sql'),
      'utf8',
    );
    expect(sql).toContain('inventory_lot_effective_quality');
    expect(sql).toContain('inventory_lot_quality_base_immutable');
    expect(sql).toContain('production issue requires released BOM material');
  });
  it('adds versioned inspection plans, typed results, disposition ledgers, and lot quality state', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0043_quality_wms_foundation.sql'),
      'utf8',
    );
    for (const table of [
      'quality_inspection_plans',
      'quality_inspection_plan_versions',
      'quality_plan_characteristics',
      'quality_inspections',
      'quality_inspection_events',
      'quality_inspection_results',
      'inventory_lot_quality_events',
    ])
      expect(sql).toContain(`CREATE TABLE ${table}`);
    expect(sql).toContain('inspection completion requires all mandatory results');
    expect(sql).toContain('numeric inspection pass result must match specification limits');
    expect(sql).toContain('failed inspection cannot release lot');
    expect(sql).toContain('quality evidence is immutable');
    expect(sql).toContain("'traceability:read'");
  });
  it('adds immutable production orders, material movements, operation reports, and rolls', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0041_production_execution_foundation.sql'),
      'utf8',
    );
    for (const table of [
      'production_orders',
      'production_order_operations',
      'production_order_events',
      'production_material_transactions',
      'production_operation_reports',
      'production_rolls',
    ])
      expect(sql).toContain(`CREATE TABLE ${table}`);
    expect(sql).toContain('production order event sequence must be contiguous');
    expect(sql).toContain('production material transaction must match its inventory movement');
    expect(sql).toContain('reported good quantity exceeds planned production quantity');
    expect(sql).toContain('pg_advisory_xact_lock');
    expect(sql).toContain('production execution evidence is immutable');
    expect(sql).toContain("'production:close'");
  });
  it('hardens operation completion and atomically received serialized output', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0042_production_execution_integrity.sql'),
      'utf8',
    );
    expect(sql).toContain('operation reporting requires an active order');
    expect(sql).toContain('production issue requires released BOM material');
    expect(sql).toContain(
      'production completion requires planned good quantity at every operation',
    );
    expect(sql).toContain('production close requires serialized finished quantity');
    expect(sql).toContain('finished roll must match its inventory receipt');
  });
  it('adds a versioned commission policy and immutable state ledger', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0031_commission_engine_immutable_ledger.sql'),
      'utf8',
    );
    for (const table of [
      'commission_policies',
      'commission_policy_versions',
      'commission_cases',
      'commission_ledger_entries',
    ])
      expect(sql).toContain(`CREATE TABLE ${table}`);
    for (const state of ['ACCRUED', 'FROZEN', 'RELEASED', 'PAID', 'CLAWED_BACK', 'CANCELLED'])
      expect(sql).toContain(`'${state}'`);
    expect(sql).toContain('commission ledger sequence is not contiguous');
    expect(sql).toContain('commission evidence is immutable');
    expect(sql).toContain("'commission:pay'");
  });
  it('adds immutable versioned risk evaluations and responsibility task events', async () => {
    const sql = await readFile(join(process.cwd(), 'migrations/0033_risk_engine_v1.sql'), 'utf8');
    for (const table of [
      'risk_policies',
      'risk_policy_versions',
      'risk_evaluations',
      'risk_tasks',
      'risk_task_events',
    ])
      expect(sql).toContain(`CREATE TABLE ${table}`);
    for (const state of ['OPEN', 'ACKNOWLEDGED', 'ESCALATED', 'CLOSED'])
      expect(sql).toContain(`'${state}'`);
    expect(sql).toContain('risk task event sequence is not contiguous');
    expect(sql).toContain('risk task closure requires evidence');
    const repair = await readFile(
      join(process.cwd(), 'migrations/0034_risk_governance_repairs.sql'),
      'utf8',
    );
    expect(repair).toContain('risk policy versions only allow DRAFT to PUBLISHED transition');
    expect(repair).toContain('risk_policy_one_published_effective_version');
  });
  it('adds versioned SKU, BOM, substitute, and routing master data', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0036_manufacturing_master_data.sql'),
      'utf8',
    );
    for (const table of [
      'manufacturing_items',
      'manufacturing_item_versions',
      'manufacturing_boms',
      'manufacturing_bom_versions',
      'manufacturing_bom_lines',
      'manufacturing_bom_substitutes',
      'manufacturing_routings',
      'manufacturing_routing_versions',
      'manufacturing_routing_operations',
    ])
      expect(sql).toContain(`CREATE TABLE ${table}`);
    expect(sql).toContain(
      'BOM publication requires published product, component, and substitute versions',
    );
    expect(sql).toContain(
      'routing publication requires a published product version and operations',
    );
    expect(sql).toContain('manufacturing publication cannot alter version content');
    expect(sql).toContain('published manufacturing child rows are immutable');
  });
  it('contains every foundational boundary and no later-engine tables', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0001_identity_authorization_foundation.sql'),
      'utf8',
    );
    for (const table of [
      'organizations',
      'employees',
      'identities',
      'sessions',
      'roles',
      'permissions',
      'data_scope_grants',
      'audit_events',
    ]) {
      expect(sql).toContain(`CREATE TABLE ${table}`);
    }
    expect(sql).toContain("'SELF','TEAM','DEPARTMENT','REGION','COMPANY','GROUP'");
    expect(sql).not.toMatch(/CREATE TABLE (sales|manufacturing|orders)/u);
  });
  it('adds insert-time hierarchy and employee tenant constraints', async () => {
    const sql = await readFile(join(process.cwd(), 'migrations/0002_tenant_integrity.sql'), 'utf8');
    expect(sql).toContain('BEFORE INSERT OR UPDATE ON organizations');
    expect(sql).toContain('FOREIGN KEY (organization_id, company_id)');
    expect(sql).toContain('REFERENCES organizations(id, owner_organization_id)');
  });
  it('hardens closure, checksums, tenant grants, and immutable audit events append-only', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0003_identity_authorization_hardening.sql'),
      'utf8',
    );
    expect(sql).toContain('maintain_organization_scope_relationships');
    expect(sql).toContain('organization hierarchy cycle');
    expect(sql).toContain('scope organization must share tenant ownership');
    expect(sql).toContain('audit events are immutable');
    expect(sql).toContain('checksum char(64)');
  });
  it('completes closure rebuilding and active typed scope validation append-only', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0004_authorization_integrity_completion.sql'),
      'utf8',
    );
    expect(sql).toContain('DELETE FROM organization_scope_relationships');
    expect(sql).toContain('organization hierarchy cycle');
    expect(sql).toContain('scope organization type does not match scope');
    expect(sql).toContain('scope organization must be active');
    expect(sql).toContain('data_scope_grants_unanchored_unique');
    expect(sql).toContain('WHERE scope_organization_id IS NULL');
    expect(sql).toContain('PARTITION BY employee_id, permission_id, scope');
    expect(sql).toContain('ORDER BY created_at, id');
    expect(sql).toContain('ranked.duplicate_rank > 1');
    expect(sql.indexOf('ranked.duplicate_rank > 1')).toBeLessThan(
      sql.indexOf('CREATE UNIQUE INDEX data_scope_grants_unanchored_unique'),
    );
    expect(sql).toContain('reject_audit_event_mutation');
  });
  it('adds immutable tenant-scoped platform engines append-only', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0005_business_platform_foundations.sql'),
      'utf8',
    );
    for (const table of [
      'master_categories',
      'master_entry_versions',
      'number_counters',
      'issued_numbers',
      'workflow_instances',
      'workflow_decisions',
      'rule_definition_versions',
      'rule_evaluations',
    ])
      expect(sql).toContain(`CREATE TABLE ${table}`);
    expect(sql).toContain('reject_immutable_row_mutation');
    expect(sql).toContain('UNIQUE(tenant_id,rendered_value)');
    expect(sql).not.toMatch(/\b(eval|Function|dynamic import)\s*\(/u);
  });
  it('hardens workflow integrity and published delete protection append-only', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0006_platform_engine_integrity.sql'),
      'utf8',
    );
    expect(sql).toContain('protect_number_published_delete');
    expect(sql).toContain('protect_workflow_published_delete');
    expect(sql).toContain('protect_rule_published_delete');
    expect(sql).toContain('workflow separation of duties violation');
    expect(sql).toContain('workflow tenant boundary violation');
    expect(sql).toContain('CREATE INDEX workflow_task_queue_idx');
  });
  it('adds E12-E15 tenant-safe append-only foundations', async () => {
    const directory = join(process.cwd(), 'migrations');
    const eventSql = await readFile(
      join(directory, '0007_event_notification_foundations.sql'),
      'utf8',
    );
    expect(eventSql).toContain('domain_event_claim_idx');
    expect(eventSql).toContain('domain_event_outbox');
    expect(eventSql).toContain('notification_recipients');
    const attachmentSql = await readFile(join(directory, '0008_attachment_foundation.sql'), 'utf8');
    expect(attachmentSql).toContain('opaque_key');
    expect(attachmentSql).not.toContain('bytea');
    const registrySql = await readFile(
      join(directory, '0009_business_object_registry.sql'),
      'utf8',
    );
    expect(registrySql).toContain('protect_business_object_published');
    expect(registrySql).not.toMatch(/sales|manufacturing/iu);
    const guards = await readFile(join(directory, '0010_foundation_tenant_guards.sql'), 'utf8');
    expect(guards).toContain('FOREIGN KEY(actor_id,tenant_id)');
    const hardening = await readFile(
      join(directory, '0011_foundation_review_hardening.sql'),
      'utf8',
    );
    expect(hardening).toContain("ALTER TYPE attachment_state ADD VALUE 'UPLOADING'");
    expect(hardening).toContain('event_consumer_deliveries');
    expect(hardening).toContain('consumer_name');
    const lifecycleEnum = await readFile(
      join(directory, '0012_foundation_operational_safety.sql'),
      'utf8',
    );
    expect(lifecycleEnum).toContain("ALTER TYPE attachment_state ADD VALUE 'DELETE_PENDING'");
    const operationalSafety = await readFile(
      join(directory, '0013_foundation_operational_safety_columns.sql'),
      'utf8',
    );
    expect(operationalSafety).toContain('upload_lease_until');
    expect(operationalSafety).toContain('actual_storage_key');
    expect(operationalSafety).toContain('attachments_delete_retry_idx');
    expect(operationalSafety).not.toContain('bytea');
    const eventFencing = await readFile(join(directory, '0014_event_claim_fencing.sql'), 'utf8');
    expect(eventFencing).toContain('claim_token uuid');
    expect(eventFencing).toContain('event_consumer_delivery_claim_consistent');
    const relationshipImmutability = await readFile(
      join(directory, '0015_published_relationship_immutability.sql'),
      'utf8',
    );
    expect(relationshipImmutability).toContain('business_object_relationships_published_immutable');
    expect(relationshipImmutability).toContain("status = 'PUBLISHED'");
    const reviewerHardening = await readFile(
      join(directory, '0016_notification_idempotency_and_registry_revision.sql'),
      'utf8',
    );
    expect(reviewerHardening).toContain('normalized_recipients');
    expect(reviewerHardening).toContain('semantic_payload');
    expect(reviewerHardening).toContain('ALTER COLUMN normalized_recipients SET NOT NULL');
  });
  it('adds tenant-safe CRM customer, lead, assignment, audit, and timeline foundations', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0017_crm_customer_lead_foundation.sql'),
      'utf8',
    );
    for (const table of [
      'customers',
      'customer_contacts',
      'customer_lifecycle_history',
      'customer_ownership_history',
      'leads',
      'lead_transitions',
      'crm_assignments',
      'customer_activities',
      'crm_command_results',
    ])
      expect(sql).toContain(`CREATE TABLE ${table}`);
    expect(sql).toContain('customer assignment tenant boundary violation');
    expect(sql).toContain('crm assignment history is immutable');
    expect(sql).toContain('customer ownership may only be ended once');
    expect(sql).toContain('customer_email_identity_unique');
    expect(sql).toContain('customer_phone_identity_unique');
    const correction = await readFile(
      join(process.cwd(), 'migrations/0018_customer_ownership_reassign_permission.sql'),
      'utf8',
    );
    expect(correction).toContain("'customer-ownership:reassign'");
    const contactIntegrity = await readFile(
      join(process.cwd(), 'migrations/0019_crm_contact_identity_integrity.sql'),
      'utf8',
    );
    expect(contactIntegrity).toContain('customer_contact_email_identity_valid');
    expect(contactIntegrity).toContain('customer_contact_phone_identity_valid');
  });
  it('adds the immutable commercial revision graph without executable rules', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0021_commercial_sales_to_cash.sql'),
      'utf8',
    );
    for (const table of [
      'opportunities',
      'opportunity_lifecycle_history',
      'ctrs',
      'ctr_versions',
      'ctr_approvals',
      'ctr_attachment_links',
      'technical_solutions',
      'technical_solution_revisions',
      'cost_model_versions',
      'cost_sheet_decisions',
      'cost_sheet_lines',
      'sales_policy_versions',
      'sales_policy_evaluations',
      'quotes',
      'quote_revisions',
      'quote_lines',
      'quote_approvals',
      'quote_issued_snapshots',
      'commercial_command_results',
    ])
      expect(sql).toContain(`CREATE TABLE ${table}`);
    expect(sql).toContain('submitted CTR version is immutable');
    expect(sql).toContain('issued quote revision is immutable');
    expect(sql).toContain('FOREIGN KEY(cost_decision_id,tenant_id)');
    expect(sql).not.toMatch(/\beval\s*\(|\bFunction\s*\(|dynamic\s+import/iu);
  });
  it('completes commercial snapshot and child immutability in an append-only migration', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0022_commercial_integrity_completion.sql'),
      'utf8',
    );
    for (const invariant of [
      'CREATE TABLE opportunity_snapshots',
      'quote_revision_opportunity_snapshot_fk',
      'published commercial definition is immutable',
      'CTR approval requires submitted version',
      'issued quote children are immutable',
      'quote_opportunity_snapshot_guard',
    ])
      expect(sql).toContain(invariant);
    expect(sql).not.toMatch(/\beval\s*\(|\bFunction\s*\(/u);
  });
  it('binds commercial retries and closes exact-pin and quote mutation gaps append-only', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0023_commercial_review_hardening.sql'),
      'utf8',
    );
    for (const invariant of [
      'request_hash char(64)',
      'commercial_command_actor_fk',
      'technical solution CTR must belong to the same opportunity',
      'cost decision requires final solution revision',
      'quote cost decision must pin quoted solution',
      'quote revisions cannot be deleted',
      'quote revision pins and commercial values are immutable',
    ])
      expect(sql).toContain(invariant);
    expect(sql).not.toMatch(/\beval\s*\(|\bFunction\s*\(/u);
  });
  it('freezes CTR attachment membership at submission append-only', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0024_ctr_attachment_snapshot_freeze.sql'),
      'utf8',
    );
    expect(sql).toContain('ctr_attachment_links_insert_guard');
    expect(sql).toContain("v.status='DRAFT'");
  });
  it('completes the platform permission catalog and extends super-admin grants', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0028_platform_permission_catalog.sql'),
      'utf8',
    );
    for (const capability of [
      'organization:read',
      'employee:read',
      'authorization:manage',
      'audit:read',
      'master-data:read',
      'number:allocate',
      'rule:evaluate',
      'workflow:decide',
    ])
      expect(sql).toContain(`'${capability}'`);
    expect(sql).toContain("roles.code='SUPER_ADMIN'");
    expect(sql).toContain("ARRAY['GROUP']::data_scope[]");
    expect(sql).toContain('ON CONFLICT(role_id,permission_id) DO NOTHING');
  });
  it('adds company scope only to governed commercial catalogs for super administrators', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0029_commercial_definition_company_scope.sql'),
      'utf8',
    );
    expect(sql).toContain("array_append(grant_row.data_scopes,'COMPANY'::data_scope)");
    expect(sql).toContain("roles.code='SUPER_ADMIN'");
    expect(sql).toContain("'cost-model:manage'");
    expect(sql).toContain("'sales-policy:manage'");
    expect(sql).not.toContain("'cost:evaluate'");
  });
  it('repairs company scope for production system administrators', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0045_system_admin_commercial_company_scope.sql'),
      'utf8',
    );
    expect(sql).toContain("ARRAY['SUPER_ADMIN', 'SYSTEM_ADMIN']");
    expect(sql).toContain("array_append(grant_row.data_scopes, 'COMPANY'::data_scope)");
    expect(sql).toContain("'cost-model:manage'");
    expect(sql).toContain("'sales-policy:manage'");
    expect(sql).not.toContain("'cost:evaluate'");
  });
  it('establishes procurement evidence and an append-only lot inventory ledger', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0037_procurement_inventory_ledger.sql'),
      'utf8',
    );
    for (const invariant of [
      'CREATE TABLE suppliers',
      'CREATE TABLE supplier_item_qualifications',
      'CREATE TABLE procurement_rfqs',
      'CREATE TABLE supplier_quotes',
      'CREATE TABLE purchase_orders',
      'CREATE TABLE goods_receipts',
      'CREATE TABLE inventory_lots',
      'CREATE TABLE inventory_movements',
      'CREATE VIEW inventory_balances',
      'procurement and inventory evidence is immutable',
      'issued purchase order lines are immutable',
      "'inventory:move'",
    ])
      expect(sql).toContain(invariant);
    expect(sql).not.toMatch(/UPDATE inventory_movements|DELETE FROM inventory_movements/iu);
  });
  it('hardens document transitions, receipt pins, and non-negative lot balances', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0038_procurement_inventory_integrity.sql'),
      'utf8',
    );
    for (const invariant of [
      'issued RFQ lines are immutable',
      'purchase order content is immutable',
      'closed purchase order is immutable',
      'receipt line must match purchase order item, lot, and order',
      'inventory movement item must match lot',
      'inventory movement cannot create negative lot balance',
      'inventory_movements_sequence_unique',
    ])
      expect(sql).toContain(invariant);
  });
  it('adds production return cumulative guards without rewriting history', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0072_production_return_guards.sql'),
      'utf8',
    );
    expect(sql).toContain('existing production return exceeds issue; reconcile before migration');
    expect(sql).toContain(
      'existing production return movement has no material transaction; reconcile before migration',
    );
    expect(sql).toContain('production_material_guards');
    expect(sql).toContain('production return exceeds cumulative issue for material resource');
    expect(sql).toContain('production material movement requires a material transaction');
    expect(sql).toContain('LOCK TABLE inventory_movements, production_material_transactions');
    expect(sql).not.toMatch(
      /UPDATE\s+production_material_transactions|DELETE\s+FROM\s+production_material_transactions/iu,
    );
  });
  it('adds immutable explainable MRP calculations and approval ledgers', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0039_mrp_planning_foundation.sql'),
      'utf8',
    );
    for (const invariant of [
      'CREATE TABLE mrp_planning_policies',
      'CREATE TABLE mrp_demand_signals',
      'CREATE TABLE mrp_runs',
      'CREATE TABLE mrp_item_calculations',
      'CREATE TABLE mrp_proposals',
      'CREATE TABLE mrp_proposal_events',
      'computed MRP evidence is immutable',
      'proposal event sequence must be contiguous',
      'frozen proposal approval requires override evidence',
      "'mrp:approve'",
    ])
      expect(sql).toContain(invariant);
  });
  it('hardens MRP policies, demands, runs, and decision run state append-only', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0040_mrp_integrity_hardening.sql'),
      'utf8',
    );
    for (const invariant of [
      'mrp_planning_policy_immutable',
      'mrp_demand_signal_immutable',
      'mrp_run_delete_forbidden',
      'proposal decisions require a computed active MRP run',
    ])
      expect(sql).toContain(invariant);
  });
  it('adds immutable collections, independent legal handoff, and debt evidence packages', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0053_collections_legal_evidence.sql'),
      'utf8',
    );
    for (const invariant of [
      'CREATE TABLE collection_cases',
      'CREATE TABLE collection_case_events',
      'CREATE TABLE collection_followups',
      'CREATE TABLE collection_promises',
      'CREATE TABLE collection_promise_events',
      'CREATE TABLE legal_handoffs',
      'CREATE TABLE legal_handoff_events',
      'CREATE TABLE debt_evidence_packages',
      'CREATE TABLE debt_evidence_package_items',
      'collection case ledger must begin at OPEN',
      'fulfilled promise requires sufficient allocation evidence',
      'legal handoff requester cannot decide own request',
      'legal case closure requires ready debt evidence package',
      'collection and legal evidence is immutable',
      "'debt-evidence:generate'",
      "('KT_COLLECTION_SPECIALIST','KT_LEGAL_CASE_MANAGER'",
    ])
      expect(sql).toContain(invariant);
    expect(sql).toContain("('KT_EXECUTIVE_VIEWER','collection:read')");
    expect(sql).not.toContain("('KT_EXECUTIVE_VIEWER','collection:manage')");
  });
  it('adds complaint, NCR, CAPA, independent verification, and atomic quality roles', async () => {
    const foundation = await readFile(
      join(process.cwd(), 'migrations/0054_complaint_ncr_capa.sql'),
      'utf8',
    );
    const hardening = await readFile(
      join(process.cwd(), 'migrations/0055_complaint_ncr_capa_hardening.sql'),
      'utf8',
    );
    const sql = `${foundation}\n${hardening}`;
    for (const invariant of [
      'CREATE TABLE customer_complaints',
      'CREATE TABLE customer_complaint_events',
      'CREATE TABLE nonconformance_reports',
      'CREATE TABLE ncr_events',
      'CREATE TABLE capa_cases',
      'CREATE TABLE capa_actions',
      'CREATE TABLE capa_action_completions',
      'CREATE TABLE capa_verifications',
      'CREATE TABLE complaint_batch_commands',
      'CREATE FUNCTION validate_capa_event',
      'complaint order must belong to customer',
      'NCR requires investigating complaint',
      "previous='TRIAGED' AND NEW.state NOT IN('INVESTIGATING','REJECTED')",
      'CAPA requires dispositioned NCR and NCR_OPEN complaint',
      'CAPA readiness requires completed actions',
      'CAPA verification requires all actions complete and ready state',
      'major complaint closure requires verified CAPA',
      'major NCR investigator cannot approve own disposition',
      'CAPA action owner cannot verify own action',
      'complaint, NCR, and CAPA evidence is immutable',
      "'complaint:triage'",
      "'ncr:disposition'",
      "'capa:verify'",
    ])
      expect(sql).toContain(invariant);
    expect(sql).toContain("('KT_CAPA_OWNER','KT_CAPA_VERIFIER'");
    expect(sql).toContain("('KT_EXECUTIVE_VIEWER','complaint:read')");
    expect(sql).not.toContain("('KT_EXECUTIVE_VIEWER','complaint:close')");
  });
  it('adds atomic complaint SLA policy read and management capabilities', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0056_complaint_sla_policy_permissions.sql'),
      'utf8',
    );
    expect(sql).toContain("('complaint-sla:read'");
    expect(sql).toContain("('complaint-sla:manage'");
    expect(sql).toContain("('KT_COMPLAINT_REGISTRAR','complaint-sla:read')");
    expect(sql).toContain("('KT_QUALITY_MANAGER','complaint-sla:manage')");
    expect(sql).not.toContain("('KT_COMPLAINT_REGISTRAR','complaint-sla:manage')");
  });
  it('requires the NCR and CAPA records to close before their complaint', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0057_complaint_closure_chain.sql'),
      'utf8',
    );
    expect(sql).toContain('CREATE FUNCTION validate_complaint_closure_chain');
    expect(sql).toContain("ns.state='CLOSED'");
    expect(sql).toContain("cs.state='CLOSED'");
    expect(sql).toContain('complaint closure requires closed NCR and CAPA');
  });
  it('separates NCR closure from investigation permissions', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0058_ncr_close_permission.sql'),
      'utf8',
    );
    expect(sql).toContain("('ncr:close'");
    expect(sql).toContain("'KT_QUALITY_MANAGER'");
    expect(sql).not.toContain("'KT_QUALITY_INVESTIGATOR'");
  });
  it('stores online business documents as append-only versions', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0059_business_document_versioning.sql'),
      'utf8',
    );
    expect(sql).toContain('CREATE TABLE business_documents');
    expect(sql).toContain('CREATE TABLE business_document_versions');
    expect(sql).toContain('business_document_versions_immutable');
    expect(sql).toContain("'business-document:read'");
    expect(sql).toContain("'business-document:manage'");
  });

  it('locks approved business documents behind independent append-only review events', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0060_business_document_approval.sql'),
      'utf8',
    );
    expect(sql).toContain('business-document:approve');
    expect(sql).toContain('business_document_review_events');
    expect(sql).toContain("'IN_REVIEW','APPROVED','REJECTED'");
    expect(sql).toContain('business_document_review_events_immutable');
  });

  it('grants online-document work to owning roles and system administrators', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0063_business_document_role_permissions.sql'),
      'utf8',
    );
    expect(sql).toContain("('KT_SOLUTION_ENGINEER','business-document:manage')");
    expect(sql).toContain("('KT_QUOTE_EDITOR','business-document:manage')");
    expect(sql).toContain("('KT_PROCUREMENT_BUYER','business-document:manage')");
    expect(sql).toContain("('KT_QUALITY_MANAGER','business-document:approve')");
    expect(sql).toContain("roles.code=ANY(ARRAY['SUPER_ADMIN','SYSTEM_ADMIN'])");
  });

  it('adds structured customer order and employee bindings to online documents', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0064_business_document_bindings.sql'),
      'utf8',
    );
    for (const column of [
      'customer_id',
      'sales_order_id',
      'operator_id',
      'salesperson_id',
      'assigned_to',
    ])
      expect(sql).toContain(`ADD COLUMN ${column}`);
    expect(sql).toContain('business document order does not belong to selected customer');
    expect(sql).toContain('business_documents_assignee_idx');
  });

  it('records one immutable, auditable first conversion per lead', async () => {
    const sql = await readFile(
      join(process.cwd(), 'migrations/0085_lead_conversion_command.sql'),
      'utf8',
    );
    expect(sql).toContain('CREATE TABLE lead_conversions');
    expect(sql).toContain('UNIQUE(tenant_id,lead_id)');
    expect(sql).toContain('UNIQUE(tenant_id,idempotency_key)');
    expect(sql).toContain('receipt_id uuid NOT NULL REFERENCES audit_events(id)');
    expect(sql).toContain('lead_conversions_immutable');
    expect(sql).toContain(
      "SELECT 'KT_LEAD_OPERATOR',id FROM permissions WHERE capability='lead:convert'",
    );
    expect(sql).toContain(
      "WHERE r.code='KT_LEAD_OPERATOR' AND p.capability='lead:convert' AND r.deleted_at IS NULL",
    );
    expect(sql).toContain("'lead-website-inquiry:read'");
    expect(sql).not.toContain("'lead:website-inquiry:read'");
  });
});
