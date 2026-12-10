# Extract

`POST /v1/extract` returns typed values from `content`. The shape of `extract` is the shape of `values`.

```json
{"content": "INVOICE 2026-117\nNordlicht GmbH, Hafenstrasse 4, Hamburg\nBill to: Acme Ltd\n\n2 x Espresso machine service: 480.00 EUR\n1 x Descaling kit: 60.00 EUR\nTotal due: 540.00 EUR\nDue date: 21 November 2026",
 "extract": {"vendor": "the company issuing the invoice",
             "total": {"type": "money", "definition": "the amount payable"},
             "due_date": {"type": "date"},
             "products": ["a product or service billed"]}}
```

```json
{"values": {"vendor": "Nordlicht GmbH", "total": {"amount": 540.0, "currency": "EUR"}, "due_date": "2026-11-21", "products": ["Espresso machine service", "Descaling kit"]},
 "results": {"total": {"value": {"amount": 540.0, "currency": "EUR"}, "text": "540.00 EUR", "start": 157, "end": 167, "probability": 0.9863, "probabilities": ["..."]}},
 "meta": {"model": "levanto-sage-2", "usage": {"input_tokens": 265, "output_tokens": 440}, "latency_ms": 127.3}}
```

## Fields

- A field is a definition string (`""` if the name says it all), `{"type", "definition"}`, or a one-item list (`["an item ordered"]`) for every mention.
- `extract` can also be a question string, or `["a question"]` for every answer to it.
- Types: `text` (default), `integer`, `decimal`, `money` (`{amount, currency}`), `date` (`YYYY-MM-DD`), `time` (`HH:MM`, plus the offset when a zone is written), `datetime` (ISO 8601, e.g. `2026-10-23T14:00+01:00`), `duration` (ISO 8601, e.g. `P3Y`).
- Values come only from what the text states. Don't ask for computed values (for "due date = issue date + 30 days", extract both parts and compute in code).

## Results

- `values[field]` is `null` when the field is absent or too close to call. Treat it like a decision's `null`.
- `results[field]` adds `text`, `start`/`end` (offsets into `content`, in Unicode code points), `probability`, and `probabilities` (the candidates, then `null`; they sum to 1). Use it to highlight the source text or to apply a stricter bar.
- Absent or undecided: when `value` is `null`, `probability` is the chance the text doesn't state it; when that is `null` too, the best candidates were too close to call.
- `parse_error` appears when the field had candidates but none reads as its type.

## Batch

`POST /v1/extract/batch`: up to 64 `contents` (fewer past 64 fields: a document counts once per 64 fields), one `extract`. Each result is `{"ok": true, "values", "results"}` or `{"ok": false, "error"}`.

## Limits

- Up to 256 fields. Past 64, the document is read again, and charged again, for each further 64.
- Field names up to 256 characters, no double quotes or line breaks, unique ignoring case.
- Content plus definitions up to 16,384 tokens per request on every plan, else `413`: split the document and send the parts as a batch.
- `429`: retry after `Retry-After`.
- Output tokens are charged (the values sent back), so ask only for the fields you need.
