# Weighbridge integration — API specification for the vendor

**Shree Rani Sati Overseas Pvt. Ltd. · Factory ERP**
Version 1.0 · 22 November 2026 · contact: the SRS Overseas ERP team

---

## 1. What we are asking for

Please expose **one read-only `GET` endpoint** on your weighbridge software that
lists weighing records. Our ERP calls it on a timer, reads the records and
creates the matching truck ticket on our side.

- Traffic is **one way**: our server calls yours. You do not need to call us,
  and you do not need to open anything towards our network.
- The endpoint is **read-only**. Nothing we send will change your data.
- We call it **every 2 minutes** by default, asking only for a recent window.
- You may return a record **before it is finished**. A truck that has only been
  weighed once should appear with its first weight and `null` for the rest; when
  the second weighing happens, the same record comes back filled in.

---

## 2. Endpoint

```
GET https://<your-host>/api/v1/weighments
```

Any path is fine — tell us the final URL and we will configure it. It must be
reachable over **HTTPS** with a certificate from a public authority.

### Request parameters

| Parameter | Type | Required | Meaning |
|---|---|---|---|
| `from` | ISO-8601 timestamp | yes | Return records weighed at or after this instant. Example: `2026-11-22T04:30:00.000Z` |
| `to` | ISO-8601 timestamp | yes | Return records weighed at or before this instant. |
| `limit` | integer | optional | Maximum records to return. We will not send this unless you ask us to. |

We always send `from` and `to` in **UTC**, with the `Z` suffix. If your system
cannot filter by time, return the last 24 hours and we will ignore the rest —
tell us and we will adjust.

### Authentication

A static bearer token, issued by you, sent on every request:

```
Authorization: Bearer <token>
Accept: application/json
```

- Please generate a **random token of at least 32 characters**.
- Send it to us **separately from this document** (not by email in plain text).
- We store it as a server-side secret. It is never exposed to a browser.
- If you would rather use a fixed API-key header or HTTP Basic, that is fine —
  tell us the header name and we will match it.
- Please **allow-list our server's egress IP addresses** if your firewall
  requires it. We will send you the current list.

---

## 3. Response

`200 OK`, `Content-Type: application/json`.

A JSON array of records, or an object with the array under `data`, `records` or
`weighments`. All four shapes are accepted; pick whichever suits you.

### Sample response

```json
{
  "data": [
    {
      "ticket_no": "9001",
      "rst_no": 501,
      "vehicle_number": "UP32 HY 6768",
      "vehicle_type": "Tractor trolley",
      "material": "IR 64 (non-basmati)",
      "gross_weight": 10000.00,
      "gross_date": "2026-11-22",
      "gross_time": "16:07:42",
      "tare_weight": 3000.00,
      "net_weight": 7000.00,
      "net_date": "2026-11-22",
      "net_time": "18:42:10",
      "direction": "inbound"
    },
    {
      "ticket_no": "9002",
      "rst_no": 502,
      "vehicle_number": "UP41HJ2481",
      "vehicle_type": "Truck",
      "material": "PR 11 Sona Masoori",
      "gross_weight": 50000.00,
      "gross_date": "2026-11-22",
      "gross_time": "17:15:03",
      "tare_weight": null,
      "net_weight": null,
      "net_date": null,
      "net_time": null,
      "direction": "inbound"
    }
  ]
}
```

The second record is a truck that has been weighed **once**. That is expected
and correct — send it exactly like this, and send it again with the tare and net
filled in once the truck is weighed out.

### Field reference

| Field | Type | Unit | Null allowed | Notes |
|---|---|---|---|---|
| `ticket_no` | string or integer | — | optional | **Your** unique id for the weighment. Strongly recommended: it is what lets us recognise the same record on a later call. Must never be reused. |
| `rst_no` | integer (or numeric string) | — | no | The RST / slip number. Must be a positive whole number. |
| `vehicle_number` | string | — | no | Registration number. Spaces and dashes are fine; we normalise to uppercase alphanumerics. |
| `vehicle_type` | string | — | yes | Free text, e.g. `Truck`, `Tractor trolley`, `Pickup`. |
| `material` | string | — | yes | Commodity as typed on the weighbridge, e.g. `IR 64 (non-basmati)`. |
| `gross_weight` | number | kilograms | yes | Loaded weight. Up to 2 decimal places. |
| `gross_date` | string `YYYY-MM-DD` | — | yes | Date of the gross weighing. |
| `gross_time` | string `HH:MM:SS` | 24-hour | yes | Time of the gross weighing. |
| `tare_weight` | number | kilograms | yes | Empty weight. |
| `net_weight` | number | kilograms | yes | `gross − tare`. |
| `net_date` | string `YYYY-MM-DD` | — | yes | Date the weighment was completed. |
| `net_time` | string `HH:MM:SS` | 24-hour | yes | Time the weighment was completed. |
| `direction` | `"inbound"` or `"outbound"` | — | optional | Incoming purchase truck or outgoing dispatch. **Please add this if you can** — see assumption A3. |

Notes on types:

- Numbers may be sent as JSON numbers (`10000.00`) or as strings (`"10,000.00"`).
  We strip thousands separators. Do not send units inside the value (`"10000 kg"`).
- Dates and times carry **no timezone**. We read them as **IST (UTC+05:30)**.
  If your clock is set to anything else, tell us (assumption A2).
- `null` and an omitted key are treated the same.

---

## 4. Error responses

Use normal HTTP status codes. A JSON body helps us log a useful message:

```json
{ "error": "invalid_token", "message": "Bearer token not recognised" }
```

| Status | When | What we do |
|---|---|---|
| `200` | Success, including an empty list | Process the records |
| `400` | `from` / `to` missing or unparseable | Log and alert; we fix our call |
| `401` / `403` | Token missing, wrong or expired | Log and alert; no retry until fixed |
| `404` | Wrong URL | Log and alert |
| `429` | We are polling too fast | Back off and retry later — send `Retry-After` if you can |
| `500` / `502` / `503` | Fault on your side | Retry on the next cycle |

An empty window must return `200` with an empty array, **not** `404`.

---

## 5. How our side consumes it

Nothing here needs action from the vendor; it is recorded so both sides know
what happens to a record after it is read.

1. Our scheduler calls `POST /api/weighbridge/sync` on our server.
2. That handler calls your `GET` endpoint for the window since the last run.
3. Each record is checked and converted to kilograms.
4. It is passed to our database function `wb_import_ticket()`, which:
   - **creates** a ticket on first sight (marked `capture_method = 'import'`,
     with your raw JSON kept for audit),
   - **completes** it when the second weight appears,
   - reports **unchanged** when nothing moved,
   - reports a **conflict** if a weight we already hold comes back different —
     we never silently overwrite a recorded weight,
   - **rejects** a record that is unusable, with the reason logged.
5. Tickets our rules cannot resolve (no RST cycle covering the date, the same
   RST already used by another vehicle, gross not greater than tare) are saved
   with status `exception` for a human to resolve. They are not discarded.

Because of step 4, **calling the endpoint repeatedly is harmless**. If in doubt,
send a record again.

### Our configuration

| Variable | Meaning |
|---|---|
| `WEIGHBRIDGE_API_URL` | Your endpoint |
| `WEIGHBRIDGE_API_TOKEN` | The bearer token you issue |
| `WEIGHBRIDGE_UNIT` | `kg`, `quintal`, `tonne` or `lb` — see A1 |
| `WEIGHBRIDGE_TIMEZONE` | Default `Asia/Kolkata` — see A2 |
| `WEIGHBRIDGE_DIRECTION` | Fallback while `direction` is absent — see A3 |
| `WEIGHBRIDGE_LOOKBACK_MINUTES` | Window size, default 1440 |
| `WEIGHBRIDGE_SYNC_SECRET` | Guards our own sync endpoint |

---

## 6. Connection steps

1. **Vendor** builds the endpoint above and generates a bearer token.
2. **Vendor** sends us: the full URL, the token (separately), and the answers to
   section 7.
3. **SRS** adds our egress IPs to your allow-list if needed.
4. **Joint test on a staging URL**, in this order:
   - empty window returns `200` with an empty array
   - one truck weighed once appears with `null` tare and net
   - the same truck, after the second weighing, comes back complete with the
     **same `ticket_no`**
   - a wrong token returns `401`
5. **SRS** runs a sync against staging and confirms tickets appear correctly.
6. **Go live**: swap to the production URL and token. We start on a 2-minute
   timer and watch the first day.

### Quick check the vendor can run

```bash
curl -s -H "Authorization: Bearer <token>" \
  "https://<your-host>/api/v1/weighments?from=2026-11-22T00:00:00.000Z&to=2026-11-22T23:59:59.000Z" \
  | head -40
```

---

## 7. Assumptions to confirm

These are what we have built to. Each one needs a yes or a correction before go-live.

| # | Assumption | Who confirms | If wrong |
|---|---|---|---|
| **A1** | All weights are in **kilograms**. | Vendor | Tell us the unit; we set `WEIGHBRIDGE_UNIT` (quintal, tonne and lb are supported). |
| **A2** | `gross_date`/`gross_time` and `net_date`/`net_time` are **IST (UTC+05:30)** local clock readings with no offset. | Vendor | Tell us the zone, or send full ISO-8601 with an offset and we will use it directly. |
| **A3** | Direction is **not** in your payload, so every imported truck is treated as **inbound** until the `direction` field is added. Outbound dispatches would be misfiled. | Vendor + SRS | Add `direction`, or give us a rule we can apply (for example, a material or a weighbridge id that means outbound). **This is the most important one to settle.** |
| **A4** | `ticket_no` is unique and never reused. | Vendor | Without it we match on RST + vehicle inside the RST cycle, which is weaker: a repeated RST in one cycle needs a human. |
| **A5** | `rst_no` is the same number the operator writes on the paper slip, and is unique within an RST cycle. | SRS + Vendor | If your software generates its own serial instead, tell us which field carries the real RST. |
| **A6** | `material` is free text. We store it with the record but do **not** match it to our variety master automatically. | SRS | If you can send our variety code instead, we can set the variety on the ticket too. |
| **A7** | A record stays available for at least **7 days** after weighing, so a failed sync can catch up. | Vendor | Tell us the retention window and we will size the catch-up accordingly. |
| **A8** | Tare has **no separate date/time** in the agreed field list, so we date the ticket by the gross weighing. | Vendor | Send `tare_date`/`tare_time` and we will record both weighings exactly. |
| **A9** | One weighbridge, one plant (Main Plant). | SRS | With more than one, add a `plant_code` or `weighbridge_id` field. |
| **A10** | Our ERP polls you. Your software cannot push to us. | Vendor | If you can push, we can add a webhook instead and drop the timer. |

---

## 8. Open question for SRS

Our own flow records **gross first, then QC, then the tare and net**, and the
purchase slip is only finalised the next morning after khad is entered. The feed
supports this directly: a record may arrive gross-only and be completed later.
Worth confirming that the weighbridge software also allows the second weighing
to be entered hours after the first, on the same record and the same `ticket_no`.
