# Errors, limits and pricing

## Status codes

| HTTP | Meaning | What the code should do |
|---|---|---|
| `400` | Invalid request or a limit below. The `detail` names the field. | Fix the request; don't retry. |
| `401` | Missing or invalid key. | Check `LEVANTO_API_KEY`. |
| `402` | This period's included usage is used up. | Stop and alert; retrying won't help until the next period or an upgrade. |
| `403` | `code: "plan_upgrade_required"`: the plan doesn't include the feature (streaming, reasoning, extended context). | Upgrade at https://platform.levanto.ai/billing, or leave the feature out; don't retry. |
| `413` | Extraction content too long. | Split the document. |
| `429` | Too many requests. | Retry after `Retry-After`. |
| `503` | Loading or temporarily unavailable. | Retry with backoff. |

`GET /ready` needs no key: `200` ready, `503` loading.

## Limits

| Kind | Field | Min | Max |
|---|---|---:|---:|
| choice | `options` | 2 | 256 (20 with an image) |
| scale | `levels` | 2 | 26 (distinct whole numbers) |
| sort | `content.value` items | 2 | 120 |
| tags | `tags` | 1 | 120 |

A decision document (text, image or list) can be up to 32K tokens, or 128K with extended context (Pro and up); a larger one returns `403` `plan_upgrade_required`. A whole call can be up to 128K tokens on every plan, each document counted once. Per call: `/decide/batch` takes up to 512 questions, `/v1/systemone` and `/v1/decisions` 64, a stream 32 at a time. Extraction reads up to 16K tokens per 64 fields and a stream session 16K, on every plan. Calls are cut off after 30 seconds. Oversized requests fail; they are never truncated.

## Pricing

Each plan includes usage each month. Calls are charged per input token, output token and search at the plan's rates (current rates: https://docs.levanto.ai/pricing.md).

- **Input:** everything Sage reads. A document counts once per request, however many questions or batch items ask about it; each question adds its own instructions and options. Reasoning reads the content again and counts it again.
- **Output:** what extraction and streaming send back, plus thinking when Sage reasons. A decision's answer has no output tokens.
- **Search:** each grounding search that runs.
- `meta.usage` reports the tokens (`billed_input_tokens` is what the input rate applies to). `POST /usage/estimate` (same body as `/decide`) predicts them without running.
