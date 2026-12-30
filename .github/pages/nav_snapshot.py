"""Convert BKG rolling RINEX NAV to the GNSS Skyplot schema-2 snapshot.

RINEX normalization comes from the project's v10 converter. Reference times
follow the RTKLIB b34 RINEX decoder conventions. See LICENSE-RTKLIB-b34.txt.
"""
import datetime as dt
import json
import math
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from collections import defaultdict

URL = "https://igs.bkg.bund.de/root_ftp/NTRIP/BRDC/brdc_last.rnx.Z"
LIMIT = 5 * 1024**2
HOUR = 3600000
DECODER = "v10-acfd04a+nav1"

UTC = dt.timezone.utc
WEEK = 604800
FIT = dict(G=7200, E=7200, C=3600, J=7200, I=7200, R=1800, S=360)
HEADER = re.compile(r'^([GRECJSI]\d{2})\s+(\d{4})\s+(\d{2})\s+(\d{2})\s+(\d{2})\s+(\d{2})\s+(\d{2})')
LEAPS = [dt.datetime.fromisoformat(d + '-01T00:00:00+00:00').timestamp() for d in (
    '1981-07','1982-07','1983-07','1985-07','1988-01','1990-01','1991-01','1992-07',
    '1993-07','1994-07','1996-01','1997-07','1999-01','2006-01','2009-01',
    '2012-07','2015-07','2017-01')]
EPOCH = dt.datetime(1980,1,6,tzinfo=UTC).timestamp()


def to_utc(seconds, system):
    if system == 'R':
        return round(seconds * 1000)
    gps = seconds + (14 if system == 'C' else 0)
    return round((gps - sum(gps >= leap + i for i, leap in enumerate(LEAPS, 1))) * 1000)

def read_values(lines, count):
    if len(lines) < count:
        raise ValueError('Truncated RINEX record')
    return [float(value.replace('D','E').replace('d','e')) if (value := line[i:i+19].strip()) else None
            for line in lines[:count] for i in range(4,80,19)]

def normalize(match, lines):
    prn, *date_parts = match.groups()
    system = prn[0]
    epoch = dt.datetime(*map(int,date_parts),tzinfo=UTC).timestamp()
    if system in 'RS':
        p = read_values(lines, 3)
        parameters = [p[i] for i in (0,4,8,1,5,9,2,6,10)]
        if p[3] is None or not all(v is not None and math.isfinite(v) for v in parameters):
            return None
        if not 15000 < math.hypot(*parameters[:3]) < 50000:
            return None
        health = int(p[3])
        channel = int(p[7]) if system == 'R' and p[7] is not None else None
        if channel is not None and channel > 127:
            channel -= 256
        return [to_utc(epoch,system),FIT[system],health,channel,parameters]
    p = read_values(lines, 7)
    parameters = [p[i] for i in (8,7,5,3,2,14,10,15,16,12,13,4,6,1,9,11)]
    if p[21] is None or not all(v is not None and math.isfinite(v) for v in parameters):
        return None
    if not (0 <= p[8] < WEEK and 4000 < p[7] < 7200 and 0 <= p[5] < 1):
        return None
    week_epoch = EPOCH + (1356 * WEEK if system == 'C' else 0)
    # Resolve seconds of week against toc. This also covers the week rollover
    # where the orbit reference is on the other side of midnight.
    toe = week_epoch + p[8] + round((epoch - week_epoch - p[8])/WEEK) * WEEK
    fit = FIT[system]
    if system == 'G' and p[25] and 0 < p[25] < 100:
        fit = min(fit, p[25]*1800)
    return [to_utc(toe,system),fit,int(p[21]),None,parameters]


def clock():
    return int(time.time() * 1000)


class BkgDownloadUnavailable(Exception):
    """BKG NAV remained unavailable after all download attempts."""


def download():
    attempts = 3
    for attempt in range(1, attempts + 1):
        print(f"BKG NAV attempt {attempt}/{attempts}", flush=True)
        try:
            return _download_once()
        except OSError as exc:
            if isinstance(exc, urllib.error.HTTPError):
                exc.close()
                # Do not retry rate limits or override a server-requested delay.
                if (exc.url != URL or exc.code not in (500, 502, 503, 504)
                        or (exc.headers and exc.headers.get("Retry-After") is not None)):
                    raise
                reason = f"HTTP {exc.code}"
            else:
                cause = exc.reason if isinstance(exc, urllib.error.URLError) else exc
                # RemoteDisconnected is a subclass of ConnectionResetError.
                if not isinstance(cause, (TimeoutError, ConnectionResetError)):
                    raise
                reason = type(cause).__name__
            if attempt == attempts:
                raise BkgDownloadUnavailable(f"{reason} after {attempts} attempts") from exc
            delay = 2 ** attempt
            print(f"BKG NAV {reason}, retrying in {delay}s", flush=True)
            time.sleep(delay)


def _download_once():
    with urllib.request.urlopen(URL, timeout=25) as response:
        data = response.read(LIMIT + 1)
        if (response.status != 200 or response.url != URL or len(data) > LIMIT
                or len(data) != int(response.headers.get("Content-Length", -1))):
            raise ValueError("invalid NAV transfer")
    return data


def unpack(data, gzip="gzip"):
    if len(data) > LIMIT or not data.startswith(b"\x1f\x9d"):
        raise ValueError("invalid compressed file")
    with tempfile.TemporaryFile() as source:
        source.write(data)
        source.seek(0)
        with subprocess.Popen([gzip, "-dc"], stdin=source, stdout=subprocess.PIPE) as child:
            raw = child.stdout.read(24 * 1024**2 + 1)
            if len(raw) > 24 * 1024**2:
                child.kill()
                raise ValueError("expanded size limit")
            if child.wait(timeout=10):
                raise ValueError("gzip failure")
    return raw.decode("ascii")


def generation(raw):
    head = raw[:1500].splitlines()
    if len(head)<4 or not head[0].startswith("     3.05") or "NAV" not in head[0] or "BCEP08BKG0" not in head[3]:
        raise ValueError("unexpected source or format")
    stamp = dt.datetime.strptime(head[1][40:60].strip(), "%Y%m%d %H%M%S UTC")
    return int(stamp.replace(tzinfo=dt.timezone.utc).timestamp() * 1000)


def reference_times(system, epoch, p):
    """b34 rinex.c decode_eph/decode_geph; epoch is the native calendar."""
    if system == "R":
        rounded = int((epoch + 450) // 900) * 900000
        return rounded, rounded
    toc = to_utc(epoch, system)
    if system == "S":
        return toc, toc
    if p[18] is None or not p[18].is_integer():
        raise ValueError("missing week")
    bds = system == "C"
    toe = EPOCH + (p[18] + (1356 if bds else 0))*WEEK + p[8]
    gps = toe + (14 if bds else 0)
    if gps - epoch > WEEK/2:
        gps -= WEEK
    elif gps - epoch < -WEEK/2:
        gps += WEEK
    return to_utc(gps, "G"), toc


def parse(raw, generated):
    # Keep overlapping message families; collapse only identical orbit epochs for geometry.
    lines = raw.splitlines()
    first = next(i for i, line in enumerate(lines) if "END OF HEADER" in line) + 1
    orbits = defaultdict(dict)
    health = defaultdict(lambda: defaultdict(list))
    i = first
    while i < len(lines):
        match = HEADER.match(lines[i])
        if not match:
            raise ValueError("invalid record header")
        prn = match[1]
        system = prn[0]
        n = {"R": 4, "S": 3}.get(system, 7)
        body = lines[i+1:i+1+n]
        if len(body) != n or any(not line.startswith("    ") for line in body):
            raise ValueError("truncated record")
        row = normalize(match, body)
        if row is None:
            raise ValueError("invalid orbit")
        p = read_values(body, n)
        epoch = dt.datetime(*map(int, match.groups()[1:]), tzinfo=dt.timezone.utc).timestamp()
        toe, toc = reference_times(system, epoch, p)
        row[0] = toe
        value = row[2]
        if p[3 if system in "RS" else 21] != value or not 0 <= value < 512:
            raise ValueError("invalid health")
        if abs(toc-generated) > 32*HOUR or abs(toe-generated) > 32*HOUR:
            raise ValueError("implausible epoch")
        source = p[17] if system == "E" else None
        iod = None if system in "RS" else p[0]
        extra = []
        if system == "R":
            extra = [float(lines[i][61:80].replace("D", "E")), p[12], p[15]]
        entry = [source, value, toc, iod, *extra]
        # b34 defaults to Galileo I/NAV. Keep both families for Health.
        if system == "E" and int(source) & 512:
            orbits[prn][toe] = row
            if entry not in health[prn][toe]:
                health[prn][toe].insert(0,entry)
        elif entry not in health[prn][toe]:
            health[prn][toe].append(entry)
        orbits[prn].setdefault(toe, row)
        i += n + 1

    if len(orbits) < 60 or sum(k.startswith("G") for k in orbits) < 15:
        raise ValueError("insufficient coverage")
    if sum(any(abs(t-generated) <= r[1]*1000 for t,r in rows.items())
           for rows in orbits.values()) < 30:
        raise ValueError("insufficient current ephemerides")
    sats = []
    for prn, rows in sorted(orbits.items()):
        keep = [t for t in sorted(rows) if t >= generated - 6*HOUR]
        if not keep:
            keep = [max(rows)]
        sats.append(dict(prn=prn, metadata=[], records=[rows[t] for t in keep],
                         messages=[health[prn][t] for t in keep]))
    return sats


def snapshot(data, fetched, interval=6, gzip="gzip"):
    raw = unpack(data, gzip)
    stamp = generation(raw)
    if not 0 <= fetched - stamp <= HOUR:
        raise ValueError("source clock ahead or generation older than one hour")
    sats = parse(raw, stamp)
    return dict(schema=2, format="rinex3-nav", source="BCEP08BKG0", decoder=DECODER,
                generation=stamp, fetched=fetched, expires=stamp+interval*HOUR,
                updated=dt.datetime.fromtimestamp(stamp/1000, dt.timezone.utc).isoformat(),
                satellites=sats)


def atomic(path, data):
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=".stage-")
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def encode(obj):
    return json.dumps(obj, allow_nan=False, separators=(",", ":")).encode("ascii")


def is_newer(new, prev):
    if new["generation"] < prev["generation"]:
        raise ValueError("generation rollback")
    if new["generation"] == prev["generation"]:
        if new["satellites"] != prev["satellites"]:
            raise ValueError("conflicting generation")
        return False
    if len(new["satellites"]) < len(prev["satellites"]) * 0.75:
        raise ValueError("sudden loss of coverage")
    return True


def commit(path, new):
    if path.exists() and not is_newer(new, json.loads(path.read_bytes())):
        return False
    atomic(path, encode(new))
    return True


def require(ok):
    if not ok:
        raise ValueError("public export policy rejected")


def public_bytes(doc):
    require(set(doc) == {"schema","format","source","decoder","generation","fetched",
                         "expires","updated","satellites"})
    require(doc["schema"] == 2 and doc["format"] == "rinex3-nav" and doc["decoder"] == DECODER
            and doc["source"] == "BCEP08BKG0")
    g = doc["generation"]
    require(all(type(doc[k]) is int for k in ("generation","fetched","expires")))
    require(0 <= doc["fetched"]-g <= HOUR and doc["expires"]-g in (6*HOUR,12*HOUR))
    require(re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+]00:00",doc["updated"]))
    require(60 <= len(doc["satellites"]) <= 500)
    seen = set()
    for s in doc["satellites"]:
        require(set(s)=={"prn","records","metadata","messages"} and s["metadata"] == [])
        prn = s["prn"]
        require(re.fullmatch(r"[GRECJSI]\d\d",prn) and prn not in seen)
        seen.add(prn)
        require(len(s["records"]) == len(s["messages"]) > 0)
        prior = 0
        for (epoch,fit,value,channel,params), messages in zip(s["records"],s["messages"]):
            require(type(epoch) is int and prior < epoch and abs(epoch-g)<=32*HOUR)
            prior = epoch
            require(0 < fit <= 7200 and value == messages[0][1] and type(value) is int)
            require(channel is None or type(channel) is int)
            require(len(params)==(9 if prn[0] in "RS" else 16) and all(type(x) in (int,float) for x in params))
            for m in messages:
                require(len(m)==(7 if prn[0]=="R" else 4) and type(m[1]) is int and 0<=m[1]<512)
                require(all(x is None or type(x) in (int,float) for x in m))
    data = encode(doc)
    require(len(data) < 1000000)
    return data
