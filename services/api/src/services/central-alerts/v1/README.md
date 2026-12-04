# Central Alerts v1

**Base Path:** `/central-alerts/v1`

Serves notices targeted at FOSSBilling installations by version range.

## Endpoint

### GET `/list`

Returns all alerts by default. Supply `limit` (an integer from 1 to 100) to
paginate. `offset` defaults to zero when omitted or unusable. An invalid
`limit` alone keeps the full-list response. Sending `offset` without a usable
`limit` returns `422 VALIDATION_ERROR`.

Successful public responses are edge-cached for 60 seconds by the effective
page. Authorization headers and ignored query parameters reuse the same cache.

Paginated responses include `pagination` next to `alerts`, as in this example.

```json
{
  "result": {
    "alerts": [
      {
        "id": "1",
        "title": "Security Alert",
        "message": "Please update your installation",
        "type": "danger",
        "dismissible": false,
        "min_fossbilling_version": "0.0.0",
        "max_fossbilling_version": "0.5.2",
        "include_preview_branch": false,
        "buttons": [
          {
            "text": "Learn More",
            "link": "https://fossbilling.org/security",
            "type": "info"
          }
        ],
        "datetime": "2023-06-30T21:43:03+00:00"
      }
    ],
    "pagination": { "limit": 1, "offset": 0, "has_more": false }
  },
  "error": null
}
```

The `type` field accepts `success`, `info`, `warning` and `danger`. Errors
return `result: null` and an `error` object with `code` and `message`.

## Database

Uses D1 database binding `DB_CENTRAL_ALERTS`. Apply migrations from `db/migrations` with `npm run db:migrate:central-alerts:local` / `:remote`.
