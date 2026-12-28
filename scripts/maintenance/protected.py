"""Common protected resource names. These complement scope and provenance checks."""

import re

from common import require

PROTECTED_NAMES = {
    ".git", ".local-acceptance", ".npmrc", ".pnpm-store", ".ssh", ".aws", ".gnupg", "pgdata",
    "data", "volume", "volumes", "certs", "backups", "release-materials", "prompt-history.txt",
    "pnpm-lock.yaml", "id_rsa", "id_ed25519", "credentials",
}
PROTECTED_EXT = (
    ".pem", ".crt", ".key", ".pfx", ".p12", ".jks", ".dump", ".sql", ".sqlite", ".sqlite3",
    ".db", ".bak", ".tar", ".tgz", ".gz", ".zip", ".zst", ".7z", ".vhdx", ".whl",
)
PROTECTED_WORDS = {"release", "rollback", "backup", "evidence", "acceptance", "secret", "credential", "recovery"}

def protected_name(name, *, evidence=False):
    lower = name.lower()
    if evidence and lower == ".local-acceptance":
        return False
    archives = (".zip", ".tgz", ".tar", ".gz")
    extension_denied = lower.endswith(PROTECTED_EXT) and not (
        evidence and lower.endswith(archives) and not lower.endswith((".dump.gz", ".sql.gz"))
    )
    words = PROTECTED_WORDS.intersection(re.split(r"[._-]+", lower))
    if evidence:
        words -= {"evidence", "acceptance"}
    return lower in PROTECTED_NAMES or lower.startswith(".env") or extension_denied or bool(words)


def check_artifact(name):
    require(not protected_name(name), f"Protected artifact name: {name}")
