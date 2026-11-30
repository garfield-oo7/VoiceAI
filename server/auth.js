import dotenv from "dotenv";

// The only file that reads process.env (bar PORT and SIDEKICK_TRIP_DIR). Everything that spends a key gets it from the
// request's principal as `env`, with no default, so a path that forgets to pass one throws instead of spending the
// owner's key.
dotenv.config({ quiet: true });

const OWNER = Object.freeze({ kind: "owner", id: "owner", env: process.env });

/** Sets req.principal for every request. Never rejects. */
export function resolvePrincipal(req, _res, next) {
  req.principal = OWNER;
  next();
}

