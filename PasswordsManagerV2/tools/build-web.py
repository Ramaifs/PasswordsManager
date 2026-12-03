"""Build the hosted GUI as a single HTML file with a separate module Worker."""

import argparse
import base64
import hashlib
import json
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
GUI = ROOT / "source" / "web"


def bundle(*, local, icon_url):
    source = (GUI / "app.js").read_text(encoding="utf-8")
    source = source.replace('src="./icon.svg"', f'src="{icon_url}"')
    javascript = "\n".join([
        f"globalThis.pmLocalMode = {str(local).lower()};",
        f"const source = {json.dumps(source, ensure_ascii=False)};",
        "const url = URL.createObjectURL(new Blob([source], {type: 'text/javascript'}));",
        "await import(url);",
    ])
    return re.sub(r"</script", r"<\\/script", javascript, flags=re.I)


def build(*, local=False, output_dir=None):
    html = (GUI / "index.html").read_text(encoding="utf-8")
    css = (GUI / "styles.css").read_text(encoding="utf-8")
    icon = base64.b64encode((GUI / "icon.svg").read_bytes()).decode("ascii")
    icon_url = f"data:image/svg+xml;base64,{icon}"
    javascript = bundle(local=local, icon_url=icon_url)
    script_hash = base64.b64encode(hashlib.sha256(javascript.encode()).digest()).decode()
    policy = (
        "default-src 'none'; script-src blob: 'sha256-" + script_hash
        + "' 'wasm-unsafe-eval'; worker-src blob:; style-src 'unsafe-inline'; "
        "img-src data:; connect-src 'self' https://www.googleapis.com; frame-src 'none'; "
        "object-src 'none'; base-uri 'none'; form-action 'none'"
    )
    if local:
        html = html.replace("</head>", '<meta name="pm-local-token" content="__PM_LOCAL_TOKEN__">\n</head>')
        html = re.sub(r'(http-equiv="Content-Security-Policy" content=")[^"]*', lambda m: m[1] + policy, html)
    else:
        html = html.replace("script-src 'self' 'wasm-unsafe-eval'", f"script-src 'self' blob: 'sha256-{script_hash}' 'wasm-unsafe-eval' https://accounts.google.com/gsi/")
        html = html.replace("worker-src 'self'", "worker-src 'self' blob:")
        html = html.replace("style-src 'self'", "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/")
        html = html.replace("connect-src 'self' https://www.googleapis.com", "connect-src 'self' https://www.googleapis.com https://accounts.google.com/gsi/")
        html = html.replace("frame-src 'none'", "frame-src https://accounts.google.com/gsi/")
    html = html.replace('href="./icon.svg"', f'href="{icon_url}"')
    html = html.replace('<link rel="stylesheet" href="./styles.css">', f'<style>{css}</style>')
    html = html.replace('<script type="module" src="./app.js"></script>', f'<script type="module">{javascript}</script>')
    destination = ROOT / "output" / ("web/weblocal/WebMainLocal.html" if local else "web/website/WebMain.html")
    if output_dir is not None:
        destination = Path(output_dir) / destination.name
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(html, encoding="utf-8", newline="\n")
    print(destination)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--local", action="store_true")
    parser.add_argument("--output-dir", type=Path)
    args = parser.parse_args()
    build(local=args.local, output_dir=args.output_dir)

