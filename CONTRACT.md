# 码鸭制造 V1 API

Independent WeChat AppID `wx2675a606d3bd242c`. API prefix `/api/v1`; all JSON responses are plain objects; errors `{error:{code,message}}`. HTTPS same origin for Admin. `Authorization: Bearer <accessToken>` for mini/device. IDs are strings. User: `{id,nickname,phoneVerified,phoneMasked}`. Scores are non-negative safe integers; game ID `leqi-manufacturing` represents only sprint-01 (12 rounds, score at most 2880). Campaign stays local. Nicknames are 1–24 Unicode characters.

- `POST /auth/wechat` `{code,inviteCode?}` -> `{accessToken,user}` (mini session). Optional public 32-hex invitation code is used only when creating a brand-new user; invalid/foreign-AppID codes do not block login, existing attribution never changes.
- `GET /invites` authenticated mini -> `{inviteCode,invitedCount}`. Counts distinct new invitees after phone verification, eye binding and first completed sprint. Repeated games/submissions do not increment the count. The first-entry count is retained if a score is later voided.
- `GET /me` -> `{user}`.
- `PATCH /me` `{nickname}` -> `{user}`.
- `POST /auth/phone` `{code}` authenticated mini; WeChat phone authorization code -> `{user}`. No handwritten phone accepted.
- `POST /bindings` authenticated, phone-verified mini -> `{qrText,expiresAt,qrPngBase64}`. PNG is pure base64; mini writes it to a temporary local image file. qrText is `${PUBLIC_ORIGIN}/bind?ticket=<random secret>`. Short-lived, one-use. No phone/token in QR other than pairing ticket.
- `POST /bindings/claim` `{ticket,agentDeviceId}` -> `{accessToken,user,expiresAt}` (device session). QR URL origin must equal configured API public origin on AIUI. Device ID is metadata, not UUID or auth. Claim ticket at most once.
- `POST /auth/logout` bearer -> `{ok:true}` revokes current session.
- `POST /games/leqi-manufacturing/runs` authenticated device -> `{runId}`.
- `POST /runs/:runId/result` authenticated device `{score,attempted,cleared,maxCombo,perfects,durationMs}` -> `{runId,score,bestScore,rank}`; idempotent exact replay, conflicting replay 409. Current game scoring is integral, so integer required. `attempted>=cleared>=perfects`, `maxCombo<=cleared`, use existing score-run bounds.
- `GET /leaderboard?gameId=leqi-manufacturing&period=all|week&limit=50` optional bearer -> `{period,items:[{rank,userId,nickname,score}],me:null|{rank,userId,nickname,score}}`. Default `all`. Best score per user, descending; tied scores share rank. `week` uses result settlement time within Monday 00:00 Asia/Shanghai to next Monday (exclusive), not run start time; history is retained.
- `POST /admin/login` `{password}` -> `{ok:true}` and HttpOnly cookie; V1 deployment uses environment `ADMIN_PASSWORD` (minimum 16 characters), no administrator token in JS/storage.
- `GET /admin/session` -> `{ok:true}` or 401.
- `POST /admin/logout` -> `{ok:true}`.
- `GET /admin/overview` -> `{users,verifiedUsers,boundDevices,submittedRuns}`.
- `GET /admin/users?limit=100` -> `{items:[{id,nickname,phoneVerified,phoneMasked,invitedCount,createdAt}]}`.
- `GET /admin/runs?limit=100` -> `{items:[{id,userId,nickname,score,status,createdAt}]}`; status `finished`/`void` (started runs omitted).
- `POST /admin/runs/:id/void` `{reason}` -> `{ok:true}`; recompute best, preserve original score and audit.
- `POST /admin/sessions/revoke-user` `{userId}` -> `{ok:true}` revokes device sessions only.
- `GET /health` outside prefix; checks DB/Redis and returns `{ok,gitCommit}` (503 when unavailable). `gitCommit` is baked into the API image.
- `GET /version.json` on Admin returns `{gitCommit}` baked into the Admin image. Deployment checks both images report the same source commit.

Admin mutation/login checks exact configured Origin. Production never mocks WeChat. Local integration tests inject test WeChat provider; production exposes no test login endpoint.

MySQL is source of truth; Redis stores expiring binding tickets and rate limits. V1 rank query uses indexed MySQL best scores (no second leaderboard source to synchronize). Docker Compose includes API/Admin/MySQL/Redis. No payment, merchant, rental, season, or role hierarchy in V1.
