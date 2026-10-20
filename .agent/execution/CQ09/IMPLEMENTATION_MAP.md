# CQ09 source map
- src/transport/deadline.ts: typed deadline, AbortController, Promise.race, finite validated duration, cleanup.
- src/cp-client.ts: wrap fetch+response.json, preserve successful and error-body CpError; deadline timeout typed read unavailable vs mutation OUTCOME_UNKNOWN.
- src/application-api.ts: existing createApplicationAssertionTransport only deadline wiring; retain assertion signing and error types; mutation timeout response OUTCOME_UNKNOWN, retryable false, no replay.
- test/*deadline*.test.ts: both transports slow headers/body, fail-closed mutation/races, normal authorization/status semantics.
