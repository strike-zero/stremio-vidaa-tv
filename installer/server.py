#!/usr/bin/env python3
"""
Stremio VIDAA Installer Server
===============================
Zero-dependency Python server that:
  1. Spoofs DNS so vidaahub.com resolves to this machine
  2. Serves the installer page over HTTPS on port 443
  3. Auto-generates a self-signed SSL certificate

Usage:  python server.py
Requires: Python 3.6+, OpenSSL CLI (for cert generation)
Run as admin/root (ports 53 and 443 are privileged).
"""

import http.server
import ssl
import socket
import struct
import threading
import subprocess
import tempfile
import os
import sys
import signal
import mimetypes
import urllib.parse
import re

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

SPOOF_DOMAIN = "vidaahub.com"
DNS_PORT = 53
HTTPS_PORT = 443
INSTALLER_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(INSTALLER_DIR)
FALLBACK_UPSTREAM_DNS_SERVERS = [("1.1.1.1", 53), ("8.8.8.8", 53)]

APP_BASE_URL = "http://192.168.100.116:8000"
ICON_URL = (
    "https://img.vidaahub.com/s3_bucket/9999/app/"
    "9999_80d92da5-01bf-4416-b46b-901c63b257d1/"
    "a14b838fd3d7a02375371564a0545f89?f=webp&resize=w_300,h_300"
)

# ---------------------------------------------------------------------------
# Utility: detect local IP
# ---------------------------------------------------------------------------

def get_local_ip():
    """Return the LAN IP address of this machine."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
    except Exception:
        ip = "127.0.0.1"
    finally:
        s.close()
    return ip


def is_ipv4_address(value):
    """Return True when value is a valid IPv4 address."""
    try:
        socket.inet_aton(value)
        return True
    except OSError:
        return False


def discover_system_dns_servers():
    """Discover upstream IPv4 DNS servers from env or host configuration."""
    env_value = os.environ.get("STREMIO_INSTALLER_DNS", "")
    if env_value.strip():
        servers = []
        for item in env_value.split(","):
            address = item.strip()
            if is_ipv4_address(address):
                servers.append((address, 53))
        if servers:
            return servers

    if os.name == "nt":
        try:
            result = subprocess.run(
                ["ipconfig", "/all"],
                check=True,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="ignore",
            )
            servers = []
            collecting = False
            for line in result.stdout.splitlines():
                if "DNS Servers" in line:
                    collecting = True
                elif collecting:
                    stripped = line.strip()
                    if not stripped or ":" in stripped:
                        collecting = False
                        continue
                else:
                    continue

                for match in re.findall(r"\b(?:\d{1,3}\.){3}\d{1,3}\b", line):
                    if is_ipv4_address(match):
                        servers.append((match, 53))
            if servers:
                return servers
        except Exception:
            pass
    else:
        try:
            servers = []
            with open("/etc/resolv.conf", "r", encoding="utf-8", errors="ignore") as handle:
                for line in handle:
                    line = line.strip()
                    if not line.startswith("nameserver "):
                        continue
                    address = line.split(None, 1)[1].strip()
                    if is_ipv4_address(address):
                        servers.append((address, 53))
            if servers:
                return servers
        except Exception:
            pass

    return list(FALLBACK_UPSTREAM_DNS_SERVERS)


UPSTREAM_DNS_SERVERS = discover_system_dns_servers()

# ---------------------------------------------------------------------------
# SSL certificate generation
# ---------------------------------------------------------------------------

def generate_self_signed_cert(cert_path, key_path):
    """Generate a self-signed certificate for vidaahub.com using OpenSSL CLI."""
    cmd = [
        "openssl", "req", "-x509", "-newkey", "rsa:2048",
        "-keyout", key_path,
        "-out", cert_path,
        "-days", "30",
        "-nodes",
        "-subj", "/CN=" + SPOOF_DOMAIN,
        "-addext", "subjectAltName=DNS:" + SPOOF_DOMAIN + ",DNS:*." + SPOOF_DOMAIN,
    ]
    try:
        subprocess.run(cmd, check=True, capture_output=True)
    except FileNotFoundError:
        print("ERROR: OpenSSL CLI not found. Please install OpenSSL and ensure")
        print("       it is on your PATH, then try again.")
        sys.exit(1)
    except subprocess.CalledProcessError as e:
        # Older OpenSSL may not support -addext; retry without it
        cmd_fallback = [
            "openssl", "req", "-x509", "-newkey", "rsa:2048",
            "-keyout", key_path,
            "-out", cert_path,
            "-days", "30",
            "-nodes",
            "-subj", "/CN=" + SPOOF_DOMAIN,
        ]
        subprocess.run(cmd_fallback, check=True, capture_output=True)

# ---------------------------------------------------------------------------
# DNS server (UDP, port 53)
# ---------------------------------------------------------------------------

def parse_dns_question(data):
    """Return the first DNS question as (domain, qtype) or (None, None)."""
    if len(data) < 12:
        return None, None

    try:
        labels = []
        offset = 12
        while offset < len(data):
            length = data[offset]
            if length == 0:
                offset += 1
                break
            offset += 1
            labels.append(data[offset:offset + length].decode("ascii", errors="replace"))
            offset += length
        qtype = struct.unpack("!H", data[offset:offset + 2])[0]
        return ".".join(labels).lower(), qtype
    except Exception:
        return None, None


def build_dns_response(data, spoof_ip):
    """Build a minimal DNS response spoofing an A-record query to spoof_ip."""
    if len(data) < 12:
        return None

    # Transaction ID
    tid = data[:2]

    # Flags: standard response, recursion available, no error
    flags = b"\x81\x80"

    # Question count (echo back), Answer count = question count
    qd_count = struct.unpack("!H", data[4:6])[0]
    an_count = qd_count
    counts = struct.pack("!HH", qd_count, an_count) + b"\x00\x00\x00\x00"

    # Copy the question section
    offset = 12
    for _ in range(qd_count):
        while offset < len(data):
            length = data[offset]
            if length == 0:
                offset += 1
                break
            offset += 1 + length
        offset += 4  # QTYPE + QCLASS

    question = data[12:offset]

    # Build answer section: one A record per question
    ip_bytes = socket.inet_aton(spoof_ip)
    answers = b""
    q_offset = 12
    for _ in range(qd_count):
        # Pointer to the name in the question section
        name_start = q_offset
        while q_offset < len(data):
            length = data[q_offset]
            if length == 0:
                q_offset += 1
                break
            q_offset += 1 + length
        q_offset += 4  # skip QTYPE + QCLASS

        answers += struct.pack("!H", 0xC000 | name_start)  # name pointer
        answers += struct.pack("!HHI", 1, 1, 60)            # TYPE A, CLASS IN, TTL 60
        answers += struct.pack("!H", 4) + ip_bytes           # RDLENGTH + IP

    return tid + flags + counts + question + answers


def build_empty_dns_response(data):
    """Build a NOERROR response with zero answers."""
    if len(data) < 12:
        return None

    tid = data[:2]
    flags = b"\x81\x80"
    qd_count = struct.unpack("!H", data[4:6])[0]
    counts = struct.pack("!HH", qd_count, 0) + b"\x00\x00\x00\x00"

    offset = 12
    for _ in range(qd_count):
        while offset < len(data):
            length = data[offset]
            if length == 0:
                offset += 1
                break
            offset += 1 + length
        offset += 4

    question = data[12:offset]
    return tid + flags + counts + question


def forward_dns_query(data):
    """Forward a DNS query upstream and return the raw response."""
    for host, port in UPSTREAM_DNS_SERVERS:
        upstream = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        upstream.settimeout(2.0)
        try:
            upstream.sendto(data, (host, port))
            response, _ = upstream.recvfrom(4096)
            return response
        except Exception:
            continue
        finally:
            upstream.close()
    return None


def dns_server(local_ip):
    """Run a UDP DNS server that spoofs only vidaahub.com and forwards the rest."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        sock.bind(("0.0.0.0", DNS_PORT))
    except PermissionError:
        print("ERROR: Cannot bind to port 53. Run this script as Administrator / root.")
        sys.exit(1)
    except OSError as e:
        print("ERROR: Cannot bind to port 53 (" + str(e) + ").")
        print("       Make sure no other DNS service is running and try again.")
        sys.exit(1)

    print("[DNS]   Listening on port " + str(DNS_PORT))

    while True:
        try:
            data, addr = sock.recvfrom(512)
            domain, qtype = parse_dns_question(data)
            response = None

            is_spoofed = domain == SPOOF_DOMAIN or (
                domain is not None and domain.endswith("." + SPOOF_DOMAIN)
            )

            if is_spoofed and qtype == 1:
                response = build_dns_response(data, local_ip)
                if response:
                    sock.sendto(response, addr)
                    print("[DNS]   " + addr[0] + " queried " + domain + " -> " + local_ip + " (spoofed)")
                continue

            if is_spoofed and qtype == 28:
                response = build_empty_dns_response(data)
                if response:
                    sock.sendto(response, addr)
                    print("[DNS]   " + addr[0] + " queried " + domain + " AAAA -> empty")
                continue

            response = forward_dns_query(data)
            if response:
                sock.sendto(response, addr)
                if domain:
                    print("[DNS]   " + addr[0] + " queried " + domain + " (forwarded)")
        except Exception:
            pass

# ---------------------------------------------------------------------------
# HTTPS server (port 443)
# ---------------------------------------------------------------------------

class InstallerHandler(http.server.SimpleHTTPRequestHandler):
    """Serve the installer UI plus the brand assets it references from app/."""

    # Icon and logo routes redirect to the remote VidaaHub image.
    # Font is still served from local disk (no remote equivalent).
    ICON_REDIRECT_PATHS = {
        "/icon.png",
        "/shared/icon.png",
        "/logo.png",
        "/shared/logo.png",
    }

    SHARED_FILES = {
        "/PlusJakartaSans.ttf": "PlusJakartaSans.ttf",
        "/shared/PlusJakartaSans.ttf": "PlusJakartaSans.ttf",
    }

    @classmethod
    def resolve_shared_file(cls, asset_name):
        for candidate in (
            os.path.join(REPO_ROOT, "app", asset_name),
            os.path.join(REPO_ROOT, asset_name),
            os.path.join(REPO_ROOT, "upstream", "theater-1.10.0", asset_name),
        ):
            if os.path.exists(candidate):
                return candidate
        return None

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=INSTALLER_DIR, **kwargs)

    def log_message(self, format, *args):
        print("[HTTPS] " + self.client_address[0] + " " + (format % args))

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/go":
            qs = urllib.parse.parse_qs(parsed.query)
            local_ip = get_local_ip()
            srv = qs.get("server", ["http://" + local_ip + ":11470"])[0]
            target = (
                APP_BASE_URL + "/?server="
                + urllib.parse.quote(srv, safe="")
            )
            self.send_response(302)
            self.send_header("Location", target)
            self.end_headers()
            return

        if path in ("/", "/index.html"):
            return super().do_GET()

        # Icon / logo: redirect to remote VidaaHub image
        if path in self.ICON_REDIRECT_PATHS:
            self.send_response(302)
            self.send_header("Location", ICON_URL)
            self.end_headers()
            return

        if path in self.SHARED_FILES:
            file_path = self.resolve_shared_file(self.SHARED_FILES[path])
            if not file_path or not os.path.exists(file_path):
                self.send_error(404, "File not found")
                return

            mime_type, _ = mimetypes.guess_type(file_path)
            self.send_response(200)
            self.send_header("Content-Type", mime_type or "application/octet-stream")
            self.send_header("Content-Length", str(os.path.getsize(file_path)))
            self.end_headers()
            with open(file_path, "rb") as handle:
                self.wfile.write(handle.read())
            return

        self.send_error(404, "File not found")

    def end_headers(self):
        # Prevent caching
        self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
        self.send_header("Pragma", "no-cache")
        super().end_headers()


def https_server(cert_path, key_path):
    """Run an HTTPS server on port 443."""
    server = http.server.HTTPServer(("0.0.0.0", HTTPS_PORT), InstallerHandler)

    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(cert_path, key_path)
    server.socket = ctx.wrap_socket(server.socket, server_side=True)

    print("[HTTPS] Listening on port " + str(HTTPS_PORT))
    server.serve_forever()


def http_quick_launch_server(port):
    """Run an optional plain-HTTP quick-launch & installer server (e.g. port 8080)."""
    server = http.server.HTTPServer(("0.0.0.0", port), InstallerHandler)
    print("[HTTP]  Listening on port " + str(port) + " (Quick-Launch: /go)")
    server.serve_forever()


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def parse_http_port(argv):
    """Return an optional HTTP port from --http-port <port> or STREMIO_HTTP_PORT."""
    for idx, arg in enumerate(argv):
        if arg == "--http-port" and idx + 1 < len(argv):
            try:
                return int(argv[idx + 1])
            except ValueError:
                pass
        elif arg.startswith("--http-port="):
            try:
                return int(arg.split("=", 1)[1])
            except ValueError:
                pass
    env_port = os.environ.get("STREMIO_HTTP_PORT", "").strip()
    if env_port:
        try:
            return int(env_port)
        except ValueError:
            pass
    return None


def main():
    local_ip = get_local_ip()
    http_port = parse_http_port(sys.argv[1:])

    print("")
    print("Stremio VIDAA Installer")
    print("=" * 40)
    print("Local IP: " + local_ip)
    print("")
    print("Step 1: On your TV, go to Settings > Network > DNS")
    print("Step 2: Set DNS to: " + local_ip)
    print("Step 3: Open the TV browser and go to: https://" + SPOOF_DOMAIN)
    print("Step 4: Click \"Install Stremio\"")
    print("Step 5: Revert DNS to automatic and restart TV")
    if http_port:
        print("")
        print("Quick-Launch (no DNS change): http://" + local_ip + ":" + str(http_port) + "/go")
    print("")

    # Generate SSL cert in a temp directory
    tmp = tempfile.mkdtemp(prefix="stremio_installer_")
    cert_path = os.path.join(tmp, "cert.pem")
    key_path = os.path.join(tmp, "key.pem")

    print("[INIT]  Generating self-signed SSL certificate...")
    generate_self_signed_cert(cert_path, key_path)
    print("[INIT]  Certificate ready")
    print("")
    upstream_hosts = ", ".join([host for host, _ in UPSTREAM_DNS_SERVERS])
    print("[INIT]  Spoofing only " + SPOOF_DOMAIN + " and forwarding all other DNS queries upstream")
    print("[INIT]  Upstream DNS servers: " + upstream_hosts)
    print("")

    # Start DNS server in a background thread
    dns_thread = threading.Thread(target=dns_server, args=(local_ip,), daemon=True)
    dns_thread.start()

    # Start HTTPS server in a background thread
    https_thread = threading.Thread(target=https_server, args=(cert_path, key_path), daemon=True)
    https_thread.start()

    if http_port:
        http_thread = threading.Thread(target=http_quick_launch_server, args=(http_port,), daemon=True)
        http_thread.start()

    print("")
    print("Waiting for TV connection... (Ctrl+C to stop)")
    print("")

    # Keep main thread alive
    try:
        signal.pause()
    except AttributeError:
        # signal.pause() not available on Windows
        try:
            while True:
                threading.Event().wait(1)
        except KeyboardInterrupt:
            pass
    except KeyboardInterrupt:
        pass

    print("\nShutting down.")


if __name__ == "__main__":
    main()
