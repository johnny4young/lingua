const SKU_CATALOG = Object.freeze({
  'TSHIRT-BLK-M': { weightGrams: 220, hsCode: '6109.10', dutyBps: 1650, hazmat: false },
  'CAP-NAVY': { weightGrams: 110, hsCode: '6505.00', dutyBps: 750, hazmat: false },
  'JACKET-ALP-L': { weightGrams: 980, hsCode: '6201.40', dutyBps: 2780, hazmat: false },
  'PACK-TRAIL-35': { weightGrams: 1420, hsCode: '4202.92', dutyBps: 1760, hazmat: false },
  'BOOTS-HIK-42': { weightGrams: 1650, hsCode: '6403.91', dutyBps: 1000, hazmat: false },
  'LANTERN-PRO': { weightGrams: 640, hsCode: '8513.10', dutyBps: 1250, hazmat: true },
  'SHELL-RAIN-M': { weightGrams: 510, hsCode: '6202.40', dutyBps: 2100, hazmat: false },
  'THERMOS-1L': { weightGrams: 580, hsCode: '9617.00', dutyBps: 720, hazmat: false },
});

const DEFAULT_META = Object.freeze({
  weightGrams: 400,
  hsCode: '9999.00',
  dutyBps: 500,
  hazmat: false,
});

export function lookupSku(sku) {
  return SKU_CATALOG[sku] ?? DEFAULT_META;
}

export function computeLineWeightGrams(line) {
  const meta = lookupSku(line.sku);
  return meta.weightGrams * line.quantity;
}

export function computeDutyRateBps(sku, international) {
  if (!international) return 0;
  return lookupSku(sku).dutyBps;
}
