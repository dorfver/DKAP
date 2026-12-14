// v46i (Decision Log 3.42 pt 6, Mitesh 02-Dec): operating units are shown by name; Oracle ids (ORG_ID, vendor / site / request
// ids) are for back-end tracing and shown only to Admin and Master Data users.
export const OU_NAMES: Record<number, string> = { 722: 'Taloja / Mumbai', 102: 'Dadra', 1193: 'Dahej', 1499: 'Lote', 1801: 'Mundra' };
/** Short unit name of an Oracle operating unit; an unknown one reads "another unit" rather than its number. */
export const ouName = (orgId: unknown): string => OU_NAMES[Number(orgId)] ?? 'another unit';
export const ouNames = (ids: unknown[]): string => [...new Set(ids.map(ouName))].join(', ');
