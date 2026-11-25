import { type ColumnDef, type RowData, tableFeatures, useTable } from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import { type ReactNode, useEffect, useMemo, useRef } from 'react';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';

/**
 * Virtualised table on the kit's Table parts: TanStack Table builds the rows, TanStack Virtual renders
 * only the visible ones (fixed row height, 10 rows of overscan) between two spacer rows that keep the
 * scroll height, so 100 000 rows cost a few dozen DOM nodes. A real <table> (fixed layout, column
 * widths on the header cells), aria-rowcount (-1 while more pages exist) and aria-rowindex per row; the
 * header is sticky inside the scroll area (the kit wrapper, sized through `containerProps`).
 * `onEndReached` fires when the last rendered row is near the end of `data` and `hasMore` is set:
 * the caller loads the next keyset page.
 */

const features = tableFeatures({});

export interface VirtualColumn<T> {
  id: string;
  header: string;
  cell: (row: T) => ReactNode;
  /**
   * Applied to the header and every cell of the column: width (the fixed layout reads it from the
   * header row; none = shares the rest), alignment, responsive visibility (`hidden sm:table-cell`).
   */
  className?: string;
}

interface VirtualTableProps<T extends RowData> {
  label: string;
  data: T[];
  columns: VirtualColumn<T>[];
  getRowId: (row: T) => string;
  hasMore: boolean;
  loadingMore?: boolean;
  onEndReached?: () => void;
  /** Row height in CSS pixels (the virtualizer measures in pixels). */
  rowHeight?: number;
  /** Classes of the scroll area (height, border...). */
  className?: string;
  /** Classes of the <table> (min width...). */
  tableClassName?: string;
}

/**
 * Keeps the scroll height of the rows not rendered. One empty cell per column with the column's
 * classes: a colSpan would add anonymous columns to the fixed layout when some columns are hidden (phones).
 */
function Spacer({ height, columns }: { height: number; columns: { id: string; className?: string }[] }) {
  return (
    <tr aria-hidden="true" style={{ height }}>
      {columns.map((c) => (
        <td key={c.id} className={cn('p-0', c.className)} />
      ))}
    </tr>
  );
}

export function VirtualTable<T extends RowData>({
  label,
  data,
  columns,
  getRowId,
  hasMore,
  loadingMore = false,
  onEndReached,
  rowHeight = 44,
  className,
  tableClassName,
}: VirtualTableProps<T>) {
  const defs = useMemo<ColumnDef<typeof features, T>[]>(
    () => columns.map((c) => ({ id: c.id, header: c.header, cell: (ctx) => c.cell(ctx.row.original) })),
    [columns],
  );
  const classOf = useMemo(() => new Map(columns.map((c) => [c.id, c.className])), [columns]);
  const table = useTable({ features, columns: defs, data, getRowId: (r: T) => getRowId(r) });
  const rows = table.getRowModel().rows;

  // The kit wraps the <table> in its scroll container: that wrapper is the virtualizer's viewport.
  const tableRef = useRef<HTMLTableElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => tableRef.current?.parentElement ?? null,
    estimateSize: () => rowHeight,
    overscan: 10,
  });
  const items = virtualizer.getVirtualItems();
  const lastIndex = items.at(-1)?.index ?? -1;
  const before = items[0]?.start ?? 0;
  const after = items.length ? virtualizer.getTotalSize() - items.at(-1)!.end : 0;

  useEffect(() => {
    if (hasMore && !loadingMore && lastIndex >= rows.length - 1 - 20) onEndReached?.();
  }, [hasMore, loadingMore, lastIndex, rows.length, onEndReached]);

  return (
    <div className="flex flex-col">
      <Table
        ref={tableRef}
        aria-label={label}
        aria-rowcount={hasMore ? -1 : rows.length + 1}
        className={cn('table-fixed', tableClassName)}
        containerProps={{
          tabIndex: 0,
          role: 'region',
          'aria-label': label,
          className: cn('focus-visible:outline-none focus-visible:ring-[0.1875rem] focus-visible:ring-ring/30', className),
        }}
      >
        <TableHeader>
          {table.getHeaderGroups().map((g) => (
            <TableRow key={g.id} aria-rowindex={1} className="hover:bg-transparent">
              {g.headers.map((h) => (
                <TableHead
                  key={h.id}
                  scope="col"
                  className={cn('sticky top-0 z-10 h-10 bg-card px-3 shadow-[inset_0_-0.0625rem_0_var(--border)]', classOf.get(h.column.id))}
                >
                  {h.isPlaceholder ? null : <table.FlexRender header={h} />}
                </TableHead>
              ))}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {before > 0 && <Spacer height={before} columns={columns} />}
          {items.map((v) => {
            const row = rows[v.index]!;
            return (
              <TableRow key={row.id} aria-rowindex={v.index + 2} style={{ height: v.size }}>
                {row.getAllCells().map((cell) => (
                  <TableCell key={cell.id} className={cn('truncate px-3 py-0', classOf.get(cell.column.id))}>
                    <table.FlexRender cell={cell} />
                  </TableCell>
                ))}
              </TableRow>
            );
          })}
          {after > 0 && <Spacer height={after} columns={columns} />}
        </TableBody>
      </Table>
      {loadingMore && (
        <p role="status" className="px-3 py-2 text-sm text-muted-foreground">
          Chargement des lignes suivantes…
        </p>
      )}
    </div>
  );
}
