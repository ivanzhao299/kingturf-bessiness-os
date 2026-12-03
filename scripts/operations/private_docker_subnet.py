#!/usr/bin/env python3
"""Choose one unused RFC 2544 /24 for a temporary isolated Docker bridge."""
import ipaddress
import secrets
import subprocess

reserved = ipaddress.ip_network('198.18.0.0/15')
used = []
try:
    identifiers = subprocess.check_output(['docker', 'network', 'ls', '-q'], text=True).split()
    for identifier in identifiers:
        raw = subprocess.check_output(
            ['docker', 'network', 'inspect', '--format', '{{range .IPAM.Config}}{{.Subnet}} {{end}}', identifier],
            text=True,
        )
        for value in raw.split():
            try:
                used.append(ipaddress.ip_network(value, strict=False))
            except ValueError:
                pass
except (OSError, subprocess.CalledProcessError) as error:
    raise SystemExit('cannot inspect local Docker subnet allocations') from error

available = [
    candidate for candidate in reserved.subnets(new_prefix=24)
    if not any(candidate.overlaps(existing) for existing in used)
]
if not available:
    raise SystemExit('no unused RFC 2544 /24 subnet remains for isolated Docker rehearsal')
print(available[secrets.randbelow(len(available))])
