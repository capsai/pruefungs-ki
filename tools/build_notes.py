#!/usr/bin/env python3
"""Baut notes.enc fuer die Handy-App aus dem Obsidian-Vault.

Aufruf: python3 build_notes.py <vault-ordner> <passwortdatei> <ausgabe/notes.enc>
Nimmt alle .md-Notizen der Fachordner, die Formelsammlung und die
Rechenregeln aus AGENT.md. Chats, Backups und Plugin-Daten bleiben draussen.
Verschluesselung: PBKDF2-SHA256 (250000 Runden) + AES-256-GCM.
"""
import base64, datetime, hashlib, json, os, re, sys

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from cryptography.hazmat.primitives import hashes

FOLDERS = ["00 Übersicht", "10 Mathematik", "20 Physik", "30 Werkstofftechnik",
           "40 Fertigungstechnik", "50 Maschinenelemente", "60 Technisches Zeichnen",
           "70 Elektro- und Steuerungstechnik", "75 Informatik und Lerntechnik",
           "80 ABU", "90 Quellen"]
SKIP = {"KI-Test Moodle.md", "Fortschritt.md", "KI-Suche (Smart Second Brain).md"}
ITER = 250000


def read_notes(vault):
    notes = []
    for f in FOLDERS:
        base = os.path.join(vault, f)
        for root, _, files in os.walk(base):
            for n in sorted(files):
                if not n.endswith(".md") or n in SKIP:
                    continue
                p = os.path.join(root, n)
                txt = open(p, encoding="utf-8").read()
                rel = os.path.relpath(p, vault).replace("\\", "/")
                notes.append({"p": rel, "t": n[:-3], "c": txt.replace("ß", "ss")})
    return notes


def agent_rules(vault):
    p = os.path.join(vault, "Agents", "S2B Agent", "AGENT.md")
    if not os.path.exists(p):
        return ""
    return open(p, encoding="utf-8").read()


def main():
    vault, pwfile, out = sys.argv[1:4]
    pw = open(pwfile, encoding="utf-8").read().strip().encode()
    notes = read_notes(vault)
    data = {"v": datetime.datetime.now().strftime("%Y-%m-%d %H:%M"),
            "notes": notes, "agent": agent_rules(vault)}
    raw = json.dumps(data, ensure_ascii=False).encode()
    salt, iv = os.urandom(16), os.urandom(12)
    key = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=salt,
                     iterations=ITER).derive(pw)
    ct = AESGCM(key).encrypt(iv, raw, None)
    blob = {"v": data["v"], "n": len(notes), "iter": ITER,
            "salt": base64.b64encode(salt).decode(), "iv": base64.b64encode(iv).decode(),
            "ct": base64.b64encode(ct).decode(),
            "sha": hashlib.sha256(raw).hexdigest()[:12]}
    with open(out, "w") as fh:
        json.dump(blob, fh)
    print(f"{len(notes)} Notizen, {len(raw)//1024} KB, Stand {data['v']}")


if __name__ == "__main__":
    main()
