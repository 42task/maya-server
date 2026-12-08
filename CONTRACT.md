# 码鸭制造 V1 API

Independent WeChat AppID `wx2675a606d3bd242c`. API prefix `/api/v1`; all JSON responses are plain objects; errors `{error:{code,message}}`. HTTPS same origin for Admin. `Authorization: Bearer <accessToken>` for mini/device. IDs are strings. User: `{id,nickname,phoneVerified,phoneMasked}`. Scores are non-negative safe integers; game ID `leqi-manufacturing` represents only sprint-01 (12 rounds, score at most 2880). Campaign stays local. Nicknames are 1–24 Unicode characters.

- `POST /auth/wechat` `{code,inviteCode?}` -> `{accessToken,user}` (mini session). Optional public 32-hex invitation code is used only when creating a brand-new user; invalid/foreign-AppID codes do not block login, existing attribution never changes.
- `GET /invites` authenticated mini -> `{inviteCode,invitedCount}`. Counts distinct newly attributed invitees immediately after verified phone authorization and their first successful eye binding; completing a game is not required. Login, viewing a share, phone authorization alone, and failed binding do not count. Repeated/concurrent binding, unlink/rebind, games and score invalidation neither increment nor remove the first-binding count. Upgrade backfills unqualified invitees with verified phones and a proven Rokid binding or historical device session, including expired/revoked sessions; existing counts and qualification timestamps are preserved.
- `GET /me` -> `{user,rokidBound}`. The binding status does not expose the Rokid account ID.
- `PATCH /me` `{nickname}` -> `{user}`.
- `POST /auth/phone` `{code}` authenticated mini; WeChat phone authorization code -> `{user}`. No handwritten phone accepted.
- `POST /bindings` authenticated, phone-verified mini -> `{qrText,expiresAt,qrPngBase64}`. PNG is pure base64; mini writes it to a temporary local image file. qrText is `${PUBLIC_ORIGIN}/bind?ticket=<random secret>`. Short-lived, one-use. No phone/token in QR other than pairing ticket.
- `POST /bindings/claim` `{ticket,accountId,accountCode}` -> `{accessToken,user,expiresAt,rokidBound:true}` (device session). The AIUI checks the QR URL against the configured HTTPS origin. The API verifies the one-time Rokid account code before accepting the pairing ticket and records a one-to-one binding to the phone-verified mini account. An existing binding to a different account returns `409 ROKID_ALREADY_BOUND`.
- `POST /auth/rokid` `{accountId,accountCode}` -> `{accessToken,user,expiresAt,rokidBound:true}`. Each login requires a fresh verified Rokid code. An account with no binding returns `404 ROKID_NOT_BOUND`.
- `DELETE /bindings/rokid` authenticated mini or linked device -> `{ok:true}`. Removes the current account's association and revokes sessions belonging to that binding.
- `POST /auth/logout` bearer -> `{ok:true}` revokes current session.
- `POST /games/leqi-manufacturing/runs` authenticated device -> `{runId}`.
- `POST /runs/:runId/result` authenticated device `{score,attempted,cleared,maxCombo,perfects,durationMs}` -> `{runId,score,bestScore,rank}`; idempotent exact replay, conflicting replay 409. Current game scoring is integral, so integer required. `attempted>=cleared>=perfects`, `maxCombo<=cleared`, use existing score-run bounds.
- `GET /leaderboard?gameId=leqi-manufacturing&period=all|week&limit=50` optional bearer -> `{period,items:[{rank,userId,nickname,score}],me:null|{rank,userId,nickname,score}}`. Default `all`. Best score per user, descending; tied scores share rank. `week` uses result settlement time within Monday 00:00 Asia/Shanghai to next Monday (exclusive), not run start time; history is retained.
- `POST /admin/auth/challenges` same-origin browser JSON `{}` -> `{id,expiresAt,confirmationCode,qrcodeUrl}`. A five-minute challenge sets a separate HttpOnly browser cookie; `id` is public 32-hex metadata, not a credential. ROOT_PHONE/authority must be configured. `qrcodeUrl` is a same-origin image endpoint.
- `GET /admin/auth/challenges/:id` original browser cookie -> `{status,expiresAt}`. States: `pending`, `scanned`, `confirmed`, `cancelled`, `consumed`, `expired`.
- `GET /admin/auth/challenges/:id/qrcode` original browser cookie -> cached PNG/JPEG WeChat unlimited code. Scene contains only `id`, page is `pages/admin/login`; server selects release/trial/develop. Errors remain safe JSON objects.
- `POST /admin/auth/challenges/:id/scan` authenticated phone-verified mini administrator, JSON `{}` -> `{status,expiresAt,origin,confirmationCode}`. Mini displays origin and six-digit confirmation code and requires an explicit decision; scanning alone grants no browser session.
- `POST /admin/auth/challenges/:id/confirm` same mini administrator `{approved:boolean}` -> `{status,expiresAt}`. Cancellation is terminal. A recovered/changed mini session requires another deliberate button click; clients must not automatically replay mutations after login recovery.
- `POST /admin/auth/challenges/:id/consume` original browser cookie + exact Origin, JSON `{}` -> `{ok:true}` with eight-hour HttpOnly/Secure/SameSite=Strict `leqi_admin` cookie. Confirmation is consumed once atomically with session creation and same-administrator previous-cookie revocation. No mini Bearer or Admin token is sent to browser JavaScript.
- Production closes the old password `POST /admin/login` (404), and old administrator sessions without a user identity are rejected. `ROOT_PHONE` initializes the first administrator only from a unique account in this AppID with a server-verified phone. Ambiguous phones fail; subsequent phone configuration changes never transfer or restore an established/revoked authority. Each Admin request rechecks current permission.
- `GET /admin/session` -> `{ok:true}` or 401.
- `POST /admin/logout` -> `{ok:true}`.
- `GET /admin/overview` -> `{users,verifiedUsers,boundDevices,submittedRuns}`. `boundDevices` counts accounts with an active Rokid binding or an unexpired device session from before Rokid binding was introduced, once per user.
- `GET /admin/users?limit=100` -> `{items:[{id,nickname,phoneVerified,phoneMasked,invitedCount,createdAt}]}`.
- `GET /admin/runs?limit=100` -> `{items:[{id,userId,nickname,score,status,createdAt}]}`; status `finished`/`void` (started runs omitted).
- `POST /admin/runs/:id/void` `{reason}` -> `{ok:true}`; recompute best, preserve original score and audit.
- `POST /admin/sessions/revoke-user` `{userId}` -> `{ok:true}` revokes device sessions only.
- `GET /health` outside prefix; checks DB/Redis and returns `{ok,gitCommit}` (503 when unavailable). `gitCommit` is baked into the API image.
- `GET /version.json` on Admin returns `{gitCommit}` baked into the Admin image. Deployment checks both images report the same source commit.

Admin mutation/login checks exact configured Origin. Production never mocks WeChat. Local integration tests inject test WeChat provider; production exposes no test login endpoint.

MySQL is source of truth; Redis stores expiring glasses binding tickets and rate limits. Admin challenges and authority are durable MySQL records; challenges older than 24 hours are cleaned in bounded batches as new challenges are created. V1 rank query uses indexed MySQL best scores (no second leaderboard source to synchronize). Docker Compose includes API/Admin/MySQL/Redis. No payment, merchant, rental, season, or multi-role hierarchy in V1.
