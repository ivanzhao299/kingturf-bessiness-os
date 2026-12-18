export const unitRate = (amount: string, unit: string) => ({
  amount,
  unit,
  currency: 'CNY',
  taxBasis: 'NET',
  source: '合成取价 A',
  effectiveDate: '2026-12-17',
});

const factor = (key: string, quantity: string, unit: string, amount: string) => ({
  key,
  quantity,
  unit,
  quantityUnit: unit === 'KG' ? 'G_PER_M2' : unit,
  price: unitRate(amount, unit),
});

export const c01Turf = {
  stitches: '160',
  stitchUnit: 'PER_M',
  rows: '65.625',
  rowUnit: 'PER_M',
  height: '25',
  heightUnit: 'MM',
  dtex: '8000',
  allowanceMm: '2',
  wastePercent: '3',
  shrinkPercent: '0',
};
export const c01Prices = {
  yarn: unitRate('12', 'KG'),
  factors: [
    factor('PRIMARY_BACKING', '1', 'M2', '2.52'),
    factor('COATING', '400', 'KG', '3'),
    factor('PACKAGING', '1', 'M2', '0.2'),
    factor('LABOR', '1', 'M2', '0.5'),
  ],
};

export const q01Project = {
  netArea: '121',
  turfArea: '126',
  layout: '合成排版 A，11 m × 11 m',
  turfSpec: '样品 50 mm',
  turf: {
    ...c01Turf,
    stitches: '200',
    rows: '100',
    height: '50',
    dtex: '12000',
    wastePercent: '5',
    shrinkPercent: '2',
  },
  items: [
    { kind: 'RUBBER', kgPerM2: '3', packageKg: '25' },
    { kind: 'SAND', kgPerM2: '30' },
    { kind: 'GLUE', coverageM2: '120' },
    { kind: 'PAD' },
    { kind: 'TAPE', quantity: '24' },
    { kind: 'WHITE', quantity: '3' },
    { kind: 'INSTALL' },
    { kind: 'FREIGHT', quantity: '1' },
  ],
};

export const q01Prices = {
  turf: {
    yarn: unitRate('12', 'KG'),
    factors: [
      factor('PRIMARY_BACKING', '1', 'M2', '1.92'),
      factor('SECONDARY_BACKING', '1', 'M2', '0.90'),
      factor('COATING', '600', 'KG', '4'),
      factor('PACKAGING', '1', 'M2', '0.40'),
      factor('LABOR', '1', 'M2', '1.50'),
      factor('ENERGY', '1', 'M2', '0.60'),
      factor('OTHER', '1', 'M2', '0.35'),
    ],
  },
  items: {
    RUBBER: unitRate('1200', 'TON'),
    SAND: unitRate('0.3', 'KG'),
    GLUE: unitRate('80', 'EA'),
    PAD: unitRate('12', 'M2'),
    TAPE: unitRate('1.5', 'M'),
    WHITE: unitRate('45', 'M2'),
    INSTALL: unitRate('8', 'M2'),
    FREIGHT: unitRate('250', 'EA'),
  },
};
export const q01Sale = {
  TURF: '70',
  RUBBER: '2',
  SAND: '0.5',
  GLUE: '100',
  PAD: '20',
  TAPE: '3',
  WHITE: '90',
  INSTALL: '12',
  FREIGHT: '300',
};
