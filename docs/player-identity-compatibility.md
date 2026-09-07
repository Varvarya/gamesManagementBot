# Legacy player identity compatibility

The original CSV importer (commit `5d472df`, which introduced the player database) accepts the same columns as the current parser. Only `displayName` is required; unknown columns are ignored.

| CSV column | Persisted Player field | Missing value |
| --- | --- | --- |
| `displayName` | `displayName` | Required |
| `telegramUserId` | `telegramUserId` | Optional |
| `telegramUsername` | `username` (without leading @) | Optional |
| `aliases` | `aliases` (pipe-separated input) | `[]` |
| `confirmed` | `isConfirmed` | `false` |
| `active` | `isActive` | `true` |

The importer generates `id`, timestamps, and `source: 'csv_import'`. Historical CSV import did not persist phone, Telegram first/last names, or `telegramName`. MTProto candidates carry Telegram and contact first/last names transiently; contact names may become the suggested player name, and Telegram names may become aliases. The optional `phone` field now preserves information already fetched by that import. No parallel identity mapping was introduced.

`Player.telegramUserId` is the existing Telegram relationship. Bot interactions look up this ID. MTProto contacts are joined by exact Telegram user ID, not by name or phone. Existing linked players receive available phone/username enrichment through this relationship without changing their canonical name or player ID. Preview does not write data, and missing phone/username does not erase stored enrichment.

Previously, CSV import could automatically update a single name/alias match and attach a Telegram ID. Such matches now produce a conflict requiring explicit resolution. A unique Telegram ID match still updates automatically. Telegram review can explicitly select an existing player or create a separate player; conflicting Telegram relationships are blocked. Name-only CSV re-imports now require resolution or skipping instead of assuming the matching name is the same person. Existing records remain untouched.

The legacy registration `findOrCreateByName` helper previously selected the first matching name; it now rejects multiple matches with `AMBIGUOUS_PLAYER_NAME`. It still resolves a unique name for name-based registration, but does not attach a Telegram identity. Admin search/duplicate suggestions use names only to offer choices; selected player IDs drive updates. Explicit admin merges also reject different Telegram IDs.

No migration is required. All added identity fields are optional. No records or IDs are regenerated or removed. Name-only players render as `👤 Олександр Іванов`; available phone, username, and Telegram ID appear on separate lines in the private admin interface. Public training and participant displays do not use this formatter.

Regression coverage includes historical minimal CSV, legacy ID rendering, blocked name-only linking, explicit linking of one of two same-name legacy records, preservation of both IDs, exact-ID enrichment, conflicting identity rejection, ambiguous registration lookup, missing UI fields, and independent edits of same-name Telegram players with and without phones.
