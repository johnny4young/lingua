const WAREHOUSES = Object.freeze([
  {
    id: 'WH-ATL',
    region: 'US-EAST',
    priority: 1,
    stock: {
      'TSHIRT-BLK-M': 50,
      'CAP-NAVY': 40,
      'JACKET-ALP-L': 1,
      'PACK-TRAIL-35': 1,
      'BOOTS-HIK-42': 0,
      'LANTERN-PRO': 0,
      'SHELL-RAIN-M': 2,
      'THERMOS-1L': 5,
    },
  },
  {
    id: 'WH-DFW',
    region: 'US-CENTRAL',
    priority: 2,
    stock: {
      'TSHIRT-BLK-M': 20,
      'CAP-NAVY': 20,
      'JACKET-ALP-L': 3,
      'PACK-TRAIL-35': 2,
      'BOOTS-HIK-42': 2,
      'LANTERN-PRO': 0,
      'SHELL-RAIN-M': 1,
      'THERMOS-1L': 3,
    },
  },
  {
    id: 'WH-RNO',
    region: 'US-WEST',
    priority: 3,
    stock: {
      'TSHIRT-BLK-M': 10,
      'CAP-NAVY': 10,
      'JACKET-ALP-L': 2,
      'PACK-TRAIL-35': 4,
      'BOOTS-HIK-42': 5,
      'LANTERN-PRO': 6,
      'SHELL-RAIN-M': 4,
      'THERMOS-1L': 8,
    },
  },
]);

export function getWarehousePools(customPools) {
  if (Array.isArray(customPools) && customPools.length > 0) {
    return [...customPools].sort((a, b) => a.priority - b.priority);
  }
  return WAREHOUSES;
}

export function availableForSku(warehouse, sku) {
  return Math.max(0, warehouse.stock[sku] ?? 0);
}
