"""Convert the four approved workbook layouts into an exclusive local import package."""
import argparse
import datetime as dt
from decimal import Decimal
import hashlib
import io
import json
import os
from pathlib import Path

import openpyxl


def string(value):
    return None if value is None or str(value).strip() == '' else str(value).strip()


def decimal(value):
    if value is None:
        return None
    result = Decimal(str(value))
    if not result.is_finite() or result < 0 or result != round(result, 6):
        raise ValueError('A source decimal is outside the supported ledger precision')
    return format(result, 'f')


def date_rows(sheet, start, column=1):
    return (r for r in range(start, sheet.max_row + 1)
            if isinstance(sheet.cell(r, column).value, (dt.date, dt.datetime)))


def supplies(book, add):
    for index, sheet in enumerate(book):
        for r, values in enumerate(sheet.iter_rows(min_row=3, values_only=True), 3):
            supplier = string(values[1])
            if not supplier:
                continue
            if index == 0:
                add('supplier', sheet.title, r, {
                    'name': supplier, 'address': string(values[2]),
                    'contact': string(values[3]), 'phone': string(values[4]),
                    'note': ' · '.join(filter(None, map(string, values[5:8]))),
                })
            else:
                add('offering', sheet.title, r, {
                    'supplierName': supplier, 'name': string(values[5]),
                    'specification': ' / '.join(filter(None, map(string, values[6:-3]))) or None,
                    'taxInclusivePrice': decimal(values[-3]), 'unit': string(values[-2]),
                    'note': string(values[-1]) or '',
                })


def sales(book, add, file_hash, seen_customers):
    sheet = book['销售流水']
    rows = set(date_rows(sheet, 4))
    groups = {
        area.min_row: set(range(area.min_row, area.max_row + 1))
        for area in sheet.merged_cells.ranges
        if area.min_col == area.max_col == 9 and area.min_row in rows
    }
    used = set().union(*groups.values())
    groups.update({r: {r} for r in rows - used if sheet.cell(r, 9).value is not None})
    group_by_row = {}
    for first, members in sorted(groups.items()):
        group = f'{file_hash}/I{first}'
        if not members <= rows:
            raise ValueError('Amount group extends outside dated sales lines')
        group_by_row.update({r: group for r in members})
        add('sales-amount', sheet.title, f'I{first}', {
            'groupKey': group, 'customer': string(sheet.cell(first, 4).value),
            'amount': decimal(sheet.cell(first, 9).value),
            'sourceRowKeys': [str(r) for r in sorted(members)],
        })
    for r in sorted(rows):
        values = [sheet.cell(r, c).value for c in range(1, 13)]
        customer = string(values[3])
        if customer and customer not in seen_customers:
            add('customer', sheet.title, r, {'name': customer})
            seen_customers.add(customer)
        add('sale', sheet.title, r, {
            'date': values[0].isoformat()[:10], 'document': string(values[2]),
            'customer': customer, 'product': string(values[4]),
            'specification': ' / '.join(filter(None, map(string, values[5:7]))) or None,
            'quantity': decimal(values[7]), 'unit': None,
            'amountGroup': group_by_row.get(r), 'note': string(values[11]) or '',
        })


def dispatches(book, add):
    sheet = book.active
    for col, qty_col, note_col in ((1, 6, 7), (9, 13, 14)):
        for r in date_rows(sheet, 3, col):
            add('dispatch', sheet.title, f'{r}:{col}', {
                'date': sheet.cell(r, col).value.isoformat()[:10],
                'document': string(sheet.cell(r, col + 1).value),
                'quantity': decimal(sheet.cell(r, qty_col).value),
                'unit': '平方米', 'paymentNote': string(sheet.cell(r, note_col).value) or '',
                'note': ' · '.join(filter(None, (string(sheet.cell(r, c).value)
                                    for c in range(col + 2, qty_col)))),
            })


def convert(paths):
    records = []
    seen_customers = set()
    for index, path in enumerate(paths):
        content = path.read_bytes()
        file_hash = hashlib.sha256(content).hexdigest()
        book = openpyxl.load_workbook(io.BytesIO(content), data_only=False)

        def add(kind, sheet, row_key, payload):
            records.append({
                'kind': kind, 'currency': 'CNY',
                'source': {'fileHash': file_hash, 'sheet': sheet, 'rowKey': str(row_key)},
                'payload': payload,
            })

        with_book = {0: supplies, 3: dispatches}.get(index)
        if with_book:
            with_book(book, add)
        else:
            sales(book, add, file_hash, seen_customers)
        book.close()
    return records


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('supplier', 'sales_early', 'sales_late', 'dispatch', 'output'):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    records = convert((args.supplier, args.sales_early, args.sales_late, args.dispatch))
    # Keep private output outside the Git tree and refuse accidental replacement.
    root = Path(__file__).resolve().parents[2]
    if args.output.resolve().is_relative_to(root):
        raise ValueError('Place the import package in a private directory outside the repository')
    with os.fdopen(os.open(args.output, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w') as target:
        json.dump({'records': records}, target, ensure_ascii=False)
    print(f'{len(records)} records prepared')


if __name__ == '__main__':
    main()
