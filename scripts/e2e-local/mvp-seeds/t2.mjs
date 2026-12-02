import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { expectedJourneyDatabase, journeyIdsForSuite } from './suite-id.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/iu;
const safeRunId = (runId) =>
  String(runId)
    .replaceAll(/[^A-Za-z0-9-]/gu, '')
    .slice(-24);

/** Resolve stable P1 master-data anchors; orders and production actions remain browser-created. */
export async function seedMvpJourneyFixture(database, { companyId, accounts, runId, suiteId }) {
  assert.equal(process.env.E2E_LOCAL_MVP_JOURNEYS, '1', 'T2 seed requires explicit opt-in');
  assert.ok(journeyIdsForSuite(suiteId)?.includes('T2'), 'T2 seed requires a T2 batch');
  assert.match(companyId, UUID, 'companyId must be a UUID');
  assert.match(runId, /^[A-Za-z0-9._:-]{1,128}$/u, 'journey run id is invalid');
  const target = await database.query('SELECT current_database() AS name');
  const viewportId = process.env.MVP_JOURNEY_VIEWPORT;
  const expectedDatabase = expectedJourneyDatabase(
    suiteId,
    viewportId,
    process.env.E2E_LOCAL_DATABASE,
  );
  assert.equal(target.rows[0]?.name, expectedDatabase, 'T2 seed database must match its viewport');

  const product = await database.query(
    `SELECT v.id AS "itemVersionId",i.id AS "itemId",i.base_unit_code AS "baseUnitCode"
       FROM manufacturing_items i
       JOIN manufacturing_item_versions v ON v.item_id=i.id AND v.tenant_id=i.tenant_id
      WHERE i.tenant_id=$1 AND i.sku='FG-KT-PRO-50' AND i.item_type='FINISHED_GOOD'
        AND v.status='PUBLISHED'
      ORDER BY v.version DESC LIMIT 1`,
    [companyId],
  );
  assert.equal(product.rowCount, 1, 'T2 requires the released P1 finished-good master version');
  const productVersion = product.rows[0];

  const bom = await database.query(
    `SELECT id,version,output_quantity::text AS "outputQuantity"
       FROM manufacturing_bom_versions
      WHERE tenant_id=$1 AND product_item_version_id=$2 AND status='PUBLISHED'
      ORDER BY effective_at DESC,version DESC LIMIT 1`,
    [companyId, productVersion.itemVersionId],
  );
  assert.equal(bom.rowCount, 1, 'T2 requires an effective published BOM v1');
  const bomVersion = bom.rows[0];
  const components = await database.query(
    `SELECT l.component_item_version_id AS "itemVersionId",i.sku,i.base_unit_code AS "baseUnitCode",
            l.quantity::text AS "quantityPerOutput",l.scrap_basis_points AS "scrapBasisPoints"
       FROM manufacturing_bom_lines l
       JOIN manufacturing_item_versions v ON v.id=l.component_item_version_id AND v.tenant_id=l.tenant_id
       JOIN manufacturing_items i ON i.id=v.item_id AND i.tenant_id=v.tenant_id
      WHERE l.tenant_id=$1 AND l.bom_version_id=$2 ORDER BY l.line_number,l.id`,
    [companyId, bomVersion.id],
  );
  assert.ok(components.rowCount > 0, 'T2 BOM v1 must have real material rows');

  const routing = await database.query(
    `SELECT id,version FROM manufacturing_routing_versions
      WHERE tenant_id=$1 AND product_item_version_id=$2 AND status='PUBLISHED'
      ORDER BY effective_at DESC,version DESC LIMIT 1`,
    [companyId, productVersion.itemVersionId],
  );
  assert.equal(routing.rowCount, 1, 'T2 requires an effective published routing');

  const supplier = await database.query(
    `SELECT s.id AS "supplierId",q.item_version_id AS "qualifiedItemVersionId"
       FROM suppliers s
       JOIN supplier_item_qualifications q ON q.tenant_id=s.tenant_id AND q.supplier_id=s.id
      WHERE s.tenant_id=$1 AND s.supplier_number='SUP-KT-YARN-001'
        AND s.status='ACTIVE' AND q.status='APPROVED'
        AND q.item_version_id=ANY($2::uuid[])
      ORDER BY q.item_version_id LIMIT 1`,
    [companyId, components.rows.map((row) => row.itemVersionId)],
  );
  assert.equal(
    supplier.rowCount,
    1,
    'T2 requires an active supplier qualified for a BOM component',
  );
  const material = components.rows.find(
    (row) => row.itemVersionId === supplier.rows[0].qualifiedItemVersionId,
  );
  assert.ok(material, 'T2 supplier qualification must match a frozen BOM component');
  const purchaseMaterial = components.rows.find((row) => row.sku === 'RM-KT-BACKING-PP');
  assert.ok(
    purchaseMaterial,
    'T2 requires the P1 BUY-policy backing component for MRP procurement',
  );
  const buyer = Object.values(accounts ?? {}).find(
    (account) => account?.roleKey === 'KT_PROCUREMENT_BUYER',
  );
  assert.ok(
    buyer?.employeeId,
    'T2 supplier qualification requires the synthetic procurement buyer',
  );
  await database.query(
    `INSERT INTO supplier_item_qualifications
       (tenant_id,supplier_id,item_version_id,status,valid_from,valid_to,minimum_order_quantity,
        lead_time_days,evidence,created_by)
     SELECT $1,$2,$3,'APPROVED','2026-01-01','2099-12-31',0,14,
            jsonb_build_object('fixture','MVP T2 supplier qualification'),$4
      WHERE NOT EXISTS (SELECT 1 FROM supplier_item_qualifications
                         WHERE tenant_id=$1 AND supplier_id=$2 AND item_version_id=$3
                           AND status='APPROVED' AND valid_from<='2099-12-31'
                           AND (valid_to IS NULL OR valid_to>='2026-01-01'))`,
    [companyId, supplier.rows[0].supplierId, purchaseMaterial.itemVersionId, buyer.employeeId],
  );

  // T2 must be independently repeatable. Create a controlled opening balance in the exact
  // disposable viewport database instead of depending on stock left by a previous P1 journey.
  const stockActor = buyer.employeeId;
  const stockLocationCode = `E2E-T2-${viewportId}-${safeRunId(runId)}-LOC`
    .toUpperCase()
    .slice(0, 48);
  const stockLotNumber = `E2E-T2-${viewportId}-${safeRunId(runId)}-LOT`.toUpperCase().slice(0, 64);
  const location = await database.query(
    `INSERT INTO inventory_locations(tenant_id,code,name,location_type)
     VALUES($1,$2,'T2 controlled opening stock','PRODUCTION') RETURNING id,code`,
    [companyId, stockLocationCode],
  );
  const finishedLocationCode = `E2E-T2-${viewportId}-${safeRunId(runId)}-FG-STORAGE`
    .toUpperCase()
    .slice(0, 48);
  const finishedLocation = await database.query(
    `INSERT INTO inventory_locations(tenant_id,code,name,location_type)
     VALUES($1,$2,'T2 finished goods storage','STORAGE') RETURNING id,code`,
    [companyId, finishedLocationCode],
  );
  const quarantineLocationCode = `E2E-T2-${viewportId}-${safeRunId(runId)}-FG-QUARANTINE`
    .toUpperCase()
    .slice(0, 48);
  const quarantineLocation = await database.query(
    `INSERT INTO inventory_locations(tenant_id,code,name,location_type,active)
     VALUES($1,$2,'T2 returned goods quarantine','QUARANTINE',true) RETURNING id,code`,
    [companyId, quarantineLocationCode],
  );
  const lot = await database.query(
    `INSERT INTO inventory_lots(tenant_id,lot_number,item_version_id,quality_status)
     VALUES($1,$2,$3,'RELEASED') RETURNING id,lot_number`,
    [companyId, stockLotNumber, material.itemVersionId],
  );
  const openingQuantity = await database.query(
    `SELECT greatest(1000::numeric,
       ceil($1::numeric*10*(10000+$2::numeric)/10000))::numeric(24,6)::text quantity`,
    [material.quantityPerOutput, material.scrapBasisPoints],
  );
  await database.query(
    `INSERT INTO inventory_movements(tenant_id,movement_type,item_version_id,lot_id,location_id,
       quantity_delta,occurred_at,source_type,source_id,canonical_hash,actor_id,correlation_id)
     VALUES($1,'ADJUSTMENT_IN',$2,$3,$4,$5,now(),'E2E_MVP_T2_OPENING_STOCK',$6,
       encode(sha256(convert_to($7,'UTF8')),'hex'),$8,$9)`,
    [
      companyId,
      material.itemVersionId,
      lot.rows[0].id,
      location.rows[0].id,
      openingQuantity.rows[0].quantity,
      randomUUID(),
      `${companyId}|${viewportId}|${runId}|${lot.rows[0].id}|${openingQuantity.rows[0].quantity}`,
      stockActor,
      randomUUID(),
    ],
  );
  const stock = {
    rowCount: 1,
    rows: [
      {
        lotId: lot.rows[0].id,
        lotNumber: lot.rows[0].lot_number,
        locationId: location.rows[0].id,
        locationCode: location.rows[0].code,
        quantity: openingQuantity.rows[0].quantity,
      },
    ],
  };

  return {
    [viewportId]: {
      companyId,
      viewportId,
      salesOrderNumber: `SO-T1-${safeRunId(runId)}-${viewportId}`,
      workOrderNumber: `WO-T2-${safeRunId(runId).toUpperCase()}-${viewportId.toUpperCase()}`,
      productItemId: productVersion.itemId,
      productItemVersionId: productVersion.itemVersionId,
      baseUnitCode: productVersion.baseUnitCode,
      bomV1Id: bomVersion.id,
      bomV1Version: bomVersion.version,
      bomOutputQuantity: bomVersion.outputQuantity,
      routingVersionId: routing.rows[0].id,
      materialItemVersionId: material.itemVersionId,
      materialBaseUnitCode: material.baseUnitCode,
      materialQuantityPerOutput: material.quantityPerOutput,
      materialScrapBasisPoints: material.scrapBasisPoints,
      supplierId: supplier.rows[0].supplierId,
      purchaseItemVersionId: purchaseMaterial.itemVersionId,
      purchaseItemSku: purchaseMaterial.sku,
      purchaseMaterialQuantityPerOutput: purchaseMaterial.quantityPerOutput,
      lotId: stock.rows[0].lotId,
      lotNumber: stock.rows[0].lotNumber,
      locationId: stock.rows[0].locationId,
      locationCode: stock.rows[0].locationCode,
      finishedRollLocationId: finishedLocation.rows[0].id,
      finishedRollLocationCode: finishedLocation.rows[0].code,
      quarantineLocationId: quarantineLocation.rows[0].id,
      quarantineLocationCode: quarantineLocation.rows[0].code,
      availableMaterialQuantity: stock.rows[0].quantity,
      expected: {
        firstSalesOrderLineQuantity: '4',
        secondSalesOrderLineQuantity: '6',
        productionQuantity: '10',
        rollQuantities: ['4', '2', '4'],
        rollSalesOrderLineIndexes: [0, 1, 1],
        poAOrdered: '10',
        poAReceived: '4',
        poAShortClosed: '6',
        replenishmentQuantity: '6',
      },
    },
  };
}
