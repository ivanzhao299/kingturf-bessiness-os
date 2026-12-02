import type { CommercialApi } from '../types';
import type { PurchaseProposalSource } from './po-ports';

function isPurchaseProposalSource(item: unknown): item is PurchaseProposalSource {
  if (typeof item !== 'object' || item === null) return false;
  const value = item as Partial<PurchaseProposalSource>;
  return (
    typeof value.id === 'string' &&
    typeof value.number === 'string' &&
    typeof value.itemVersionId === 'string' &&
    typeof value.sku === 'string' &&
    typeof value.itemName === 'string' &&
    typeof value.quantity === 'string' &&
    typeof value.unitCode === 'string' &&
    typeof value.requiredAt === 'string'
  );
}

export async function loadPurchaseProposalSources(read: CommercialApi['get'], query: string) {
  if (!read) return { items: [], hasMore: false };
  const search = query.trim();
  const path = '/api/v1/purchase-orders/proposal-sources';
  const response = await read(search === '' ? path : `${path}?q=${encodeURIComponent(search)}`);
  const body = response as { items?: unknown; hasMore?: unknown } | null;
  const items = Array.isArray(body?.items) ? body.items.filter(isPurchaseProposalSource) : [];
  return { items, hasMore: body?.hasMore === true };
}
