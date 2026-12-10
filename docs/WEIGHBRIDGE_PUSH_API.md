# Weighbridge → ERP push API

**Shree Rani Sati Overseas Pvt. Ltd. · Factory ERP**
Version 1.1 · 10 December 2026

Your weighbridge software sends each weighing to our ERP over HTTPS:

| # | What | Method & path |
|---|---|---|
| 1 | First weighing → new ticket | `POST /api/weighbridge/v1/tickets` |
| 2 | Second weighing → complete the ticket | `PUT /api/weighbridge/v1/tickets/{id}` |
| 3 | View tickets (with filters) | `GET /api/weighbridge/v1/tickets` · `GET /api/weighbridge/v1/tickets/{id}` |
| 4 | Live scale reading (optional) | `POST /api/weighbridge/v1/live` |

**Base URL:** `https://srs-factory-erp.srs-factory-erp.workers.dev`

---

## Authentication

Every request carries the machine's API key:

```
Authorization: Bearer srswb_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
Content-Type: application/json
```

- Each weighbridge machine gets **its own key**. The ERP administrator creates it under Weighbridge → Machines (API) and gives it to you.
- Keep it secret. If it is lost or leaked, we revoke it and issue a new one. A revoked key stops working at once (`401`).
- Only HTTPS is accepted.

## Units and time

- Weights are in **kilograms** by default. To send quintals or tonnes, add `"unit": "quintal"` or `"unit": "tonne"` to the body.
- Date-times are ISO-8601, e.g. `2026-11-23T09:30:00+05:30`. A date-time **without** an offset is read as **India time (IST)**.

## Responses

Success: `{"ok": true, ...}`. Failure:

```json
{ "ok": false, "error": { "code": "VALIDATION", "message": "direction must be inbound (purchase) or outbound (sales)" } }
```

| HTTP | `code` | Meaning | What to do |
|---|---|---|---|
| 200 | — | OK (or nothing new: `"result": "exists"` / `"unchanged"`) | Nothing |
| 201 | — | Ticket created | Store `ticket.id` (or keep using your own `ticket_ref`) |
| 400 | `BAD_JSON` | Body is not a JSON object | Fix the request |
| 401 | `UNAUTHORISED` | Key missing, wrong or revoked | Check the key with the ERP team |
| 404 | `NOT_FOUND` | No such ticket | Check the `{id}` |
| 409 | `CONFLICT` | Clashes with what is already recorded (e.g. a different second weight) | Do **not** retry; the ERP team corrects it |
| 422 | `VALIDATION` | A field is missing or wrong | Fix the field named in `message` |
| 500 / 503 | `SERVER_ERROR` / `NOT_CONFIGURED` | Our side | Retry later (e.g. after 30 s, then every few minutes) |

**Safe to retry.** If a request times out, send it again. With the same `ticket_ref`, the ticket is never created twice, and the same second weight sent again returns `"unchanged"`.

## The ticket object

Every endpoint returns tickets like this:

```json
{
  "id": "8b1c3d6e-2f4a-4c1e-9a7b-1d2e3f4a5b6c",
  "pid": "PID-000142",
  "rst": 139,
  "rst_cycle": "C2026-2",
  "vehicle_no": "UP 32 AB 4401",
  "vehicle_type": "Truck",
  "direction": "inbound",
  "gross_kg": 16540,
  "tare_kg": 5530,
  "net_kg": 11010,
  "second_weight_pending": false,
  "status": "awaiting_qc",
  "exception_reason": null,
  "ticket_ref": "K1-000139",
  "weighed_at": "2026-11-23T03:20:00+00:00",
  "created_at": "2026-11-23T03:20:04+00:00",
  "updated_at": "2026-11-23T07:56:12+00:00",
  "receiving": {
    "qc_status": "posted",
    "final": true,
    "party": "Ram Kisan",
    "broker": "Ramesh Dalal",
    "variety": "1121 Basmati",
    "moisture_pct": 17.5,
    "bag_status": "returned",
    "bags_total": 400,
    "bags_accepted": 390,
    "bags_rejected": 6,
    "bags_returned": 4,
    "claim": null,
    "...": "same fields as section 5"
  }
}
```

`receiving` (since 10 Dec 2026): for a **purchase (inbound)** truck, the ERP's unloading QC result, the same block as section 5: moisture, bags received or returned, bags accepted and rejected, party, broker, claim. Before QC starts it is `{"qc_status": "not_started", "final": false}`. For a **sales (outbound)** truck it is `null`. **Print the receiving slip for the driver only when `receiving.final` is `true`.**

`status` is set by the ERP: `awaiting_qc` (normal), `exception` (needs a person, e.g. no RST cycle for the date, or the same RST on another vehicle), `duplicate` (same RST and vehicle already captured), and later `qc_in_progress`, `submitted`, `posted`, `cancelled`.

---

## 1. First weighing — `POST /api/weighbridge/v1/tickets`

| Field | Type | Required | Notes |
|---|---|---|---|
| `rst` | integer | yes | RST number printed on the slip |
| `vehicle_no` | string | yes | e.g. `UP 32 AB 4401` (spaces and case do not matter) |
| `direction` | string | yes | `inbound` = purchase (comes in loaded) · `outbound` = sales (comes in empty) |
| `gross_kg` or `tare_kg` | number | one of them | The first weight. Or send `first_weight_kg`: it is taken as gross for `inbound`, tare for `outbound` |
| `ticket_ref` | string | recommended | **Your** ticket / record number. Makes retries safe and lets you use it as `{id}` later |
| `vehicle_type` | string | no | e.g. `Truck`, `Tractor trolley` |
| `weighed_at` | date-time | no | When the weight was taken. Default: now. If it is more than 5 minutes ahead of India time (PC clock fast or wrong time zone), the ticket is still created with the time the ERP received it, and the reply carries a `warning`. |
| `unit` | string | no | `kg` (default), `quintal`, `tonne` |

```bash
curl -X POST https://srs-factory-erp.srs-factory-erp.workers.dev/api/weighbridge/v1/tickets \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"rst": 139, "vehicle_no": "UP 32 AB 4401", "vehicle_type": "Truck",
       "direction": "inbound", "gross_kg": 16540,
       "ticket_ref": "K1-000139", "weighed_at": "2026-11-23T08:50:00+05:30"}'
```

`201 Created`:

```json
{ "ok": true, "result": "created", "ticket": { "id": "…", "pid": "PID-000142", "rst": 139, "gross_kg": 16540, "tare_kg": null, "second_weight_pending": true, "status": "awaiting_qc", … } }
```

Same `ticket_ref` again → `200` with `"result": "exists"` and the same ticket. Same `ticket_ref` with a different RST or vehicle → `409`.

## 2. Second weighing — `PUT /api/weighbridge/v1/tickets/{id}`

`{id}` can be the ERP `id`, the `pid` (`PID-000142`) or **your `ticket_ref`**.

| Field | Type | Required | Notes |
|---|---|---|---|
| `second_weight_kg` | number | yes* | Fills whichever weight is missing (tare for a purchase truck, gross for a sales truck). If the truck is **heavier** at the second weighing it was loaded (sales); if **lighter**, unloaded (purchase). When that does not match the `direction` sent with the first weight, the ERP turns the ticket around (before QC starts) and the reply carries a `warning`. Please still send the right `direction`. |
| `gross_kg` / `tare_kg` | number | *or these | To say explicitly which weight it is |
| `vehicle_type` | string | no | Saved only if it was not sent before |
| `unit` | string | no | `kg` (default), `quintal`, `tonne` |

```bash
curl -X PUT https://srs-factory-erp.srs-factory-erp.workers.dev/api/weighbridge/v1/tickets/K1-000139 \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"second_weight_kg": 5530}'
```

`200`:

```json
{ "ok": true, "result": "completed", "ticket": { "gross_kg": 16540, "tare_kg": 5530, "net_kg": 11010, "second_weight_pending": false, … } }
```

- Gross must be greater than tare, or you get `422`.
- A weight already recorded is **never overwritten** from the machine. The same value again → `200 "unchanged"`; a different value → `409`. Corrections are made by a person in the ERP.
- A `cancelled` or `duplicate` ticket → `409`.

## 3. View tickets — `GET /api/weighbridge/v1/tickets`

| Query parameter | Example | Meaning |
|---|---|---|
| `rst` | `139` | Exact RST |
| `vehicle_no` | `UP32AB` | Vehicle contains this (spaces ignored) |
| `status` | `awaiting_qc,exception` | One or more statuses, comma-separated |
| `direction` | `inbound` | `inbound` or `outbound` |
| `pending` | `true` | `true` = second weight still missing · `false` = both weights in |
| `from`, `to` | `2026-11-23` or `2026-11-23T06:00:00+05:30` | Weighed between (a bare date in `to` means the end of that day) |
| `ticket_ref` | `K1-000139` | Your ticket number |
| `limit`, `offset` | `50`, `0` | Paging. `limit` is at most 200 (default 50) |

```bash
curl "https://srs-factory-erp.srs-factory-erp.workers.dev/api/weighbridge/v1/tickets?pending=true&from=2026-11-23" \
  -H "Authorization: Bearer $KEY"
```

```json
{ "ok": true, "total": 3, "limit": 50, "offset": 0, "tickets": [ { … }, { … }, { … } ] }
```

Newest first. One ticket: `GET /api/weighbridge/v1/tickets/{id}` → `{ "ok": true, "ticket": { … } }`.

Every ticket in these replies carries the `receiving` block (purchase trucks), so one call gives you the weights and the QC result to print. Prices are never sent.

## 4. Live weight (optional) — `POST /api/weighbridge/v1/live`

Sends the scale's current reading so the operator sees it live on the ERP's capture screen and can press "Use as gross / tare".

| Field | Type | Required | Notes |
|---|---|---|---|
| `weight_kg` | number | yes | Current reading |
| `stable` | boolean | no | `true` when the reading has settled. The ERP only lets the operator use a stable reading |
| `read_at` | date-time | no | Default: now |
| `unit` | string | no | `kg` (default), `quintal`, `tonne` |

```bash
curl -X POST https://srs-factory-erp.srs-factory-erp.workers.dev/api/weighbridge/v1/live \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"weight_kg": 16540, "stable": true}'
```

`200`: `{ "ok": true, "device": "Kanta 1", "weight_kg": 16540 }`

Send it every 1–2 seconds while a truck is on the scale, or only when the reading changes. Only the latest reading is kept. The screen marks it "no new reading" after 15 seconds of silence.

## 5. Receiving details for the slip — `GET /api/weighbridge/v1/tickets/{id}/receiving`

For a **purchase (inbound)** truck, the result of the ERP's unloading QC, to print on the weighbridge slip as the supplier's receiving note. `{id}` is your `ticket_ref`, the PID or the ERP id. Call it when you print the second-weight slip.

```bash
curl https://srs-factory-erp.srs-factory-erp.workers.dev/api/weighbridge/v1/tickets/K1-000139/receiving \
  -H "Authorization: Bearer $KEY"
```

`200`:

```json
{
  "ok": true,
  "ticket": { "pid": "PID-000123", "rst": 139, "ticket_ref": "K1-000139", "vehicle_no": "UP 32 AB 4401" },
  "receiving": {
    "qc_status": "submitted",
    "final": true,
    "qc_no": "PID-000130",
    "qc_at": "2026-12-01T09:12:00+00:00",
    "party": "Ram Kisan",
    "broker": "Ramesh Dalal",
    "variety": "1121 Basmati",
    "moisture_pct": 17.5,
    "bag_status": "returned",
    "bags_total": 400,
    "bags_accepted": 390,
    "bags_rejected": 6,
    "bags_returned": 4,
    "claim": { "basis": "per_qtl", "rate_per_qtl": 25, "amount": null, "reason": "Discolour" },
    "remarks": null,
    "lines": [ { "variety": "1121 Basmati", "moisture_pct": 17.5, "bags_total": 400, "bags_accepted": 390, "bags_rejected": 6, "bags_returned": 4 } ]
  }
}
```

| Field | Meaning |
|---|---|
| `qc_status` | `not_started` (no QC yet — nothing else is sent), `draft` (QC man still entering), `submitted`, `posted` |
| `final` | `true` once QC is submitted or posted. **Print only when `final` is true**; a draft can still change |
| `moisture_pct` | Moisture %. With more than one variety, the average weighted by bags (each variety is in `lines`) |
| `bag_status` | `received` (bags stay with us) or `returned` (bags go back to the party) |
| `bags_total` / `bags_accepted` / `bags_rejected` / `bags_returned` | Bag counts. accepted = total − rejected − returned |
| `claim` | `null` if no claim. `basis` `per_qtl` → `rate_per_qtl` (₹ per quintal); `basis` `total` → `amount` (₹). `reason` is the QC man's note |
| `party`, `broker` | Names, when known (either may be `null`) |

A sales (outbound) truck gives `422 VALIDATION` — receiving details are for purchase trucks only.

---

## Typical flow

1. Truck arrives and is weighed → `POST /tickets` with the first weight and your `ticket_ref`.
2. Truck unloads (purchase) or loads (sales) and is weighed again → `PUT /tickets/{ticket_ref}` with `second_weight_kg`.
3. On any network error, retry the same request; it is safe.
4. (Optional) While the truck is on the scale → `POST /live` every second or two.
5. Purchase truck, before printing the slip → `GET /tickets/{ticket_ref}/receiving`; print moisture, bags and claim when `final` is `true`.
