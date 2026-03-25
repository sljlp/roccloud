#!/usr/bin/env python3
"""RocCloud CLI — command-line client for RocCloud file storage."""

import argparse
import json
import os
import sys
import time
import shutil
from pathlib import Path

try:
    import requests
except ImportError:
    print("Error: 'requests' package is required.  Install with:  pip install requests")
    sys.exit(1)

CONFIG_PATH = Path.home() / '.roccloud.json'


def _human_size(n):
    if n < 1024:
        return f'{n} B'
    if n < 1024 ** 2:
        return f'{n / 1024:.1f} KB'
    if n < 1024 ** 3:
        return f'{n / 1024 ** 2:.1f} MB'
    return f'{n / 1024 ** 3:.2f} GB'


class ProgressBar:
    """Terminal progress bar with speed and ETA."""

    def __init__(self, total, desc='', width=None):
        self.total = total
        self.desc = desc
        self.loaded = 0
        self.start = time.time()
        self.last_print = 0
        tw = shutil.get_terminal_size((80, 20)).columns
        self.width = width or max(20, tw - 2)
        self._print()

    def update(self, n):
        self.loaded += n
        now = time.time()
        if now - self.last_print >= 0.1 or self.loaded >= self.total:
            self.last_print = now
            self._print()

    def _print(self):
        elapsed = time.time() - self.start
        pct = self.loaded / self.total if self.total else 0
        speed = self.loaded / elapsed if elapsed > 0.5 else 0
        eta = (self.total - self.loaded) / speed if speed > 0 else 0

        bar_label = f'{self.desc}  {pct * 100:5.1f}%'
        stats = f'{_human_size(self.loaded)}/{_human_size(self.total)}  {_human_size(speed)}/s  ETA {int(eta)}s'
        bar_space = self.width - len(bar_label) - len(stats) - 5
        if bar_space < 8:
            bar_space = 8
        filled = int(bar_space * pct)
        bar = '█' * filled + '░' * (bar_space - filled)
        line = f'\r{bar_label} [{bar}] {stats}'
        sys.stdout.write(line.ljust(self.width))
        sys.stdout.flush()

    def finish(self):
        self.loaded = self.total
        self._print()
        sys.stdout.write('\n')
        sys.stdout.flush()


def load_config():
    if CONFIG_PATH.exists():
        return json.loads(CONFIG_PATH.read_text())
    return {}


def save_config(cfg):
    CONFIG_PATH.write_text(json.dumps(cfg, indent=2))


def get_session(cfg):
    server = cfg.get('server', '').rstrip('/')
    token = cfg.get('token', '')
    if not server or not token:
        print('Error: 未登录，请先执行 login')
        sys.exit(1)
    return server, {'Authorization': f'Bearer {token}'}


# ── Commands ──────────────────────────────────────────────────────────────

def cmd_login(args):
    server = args.server
    if not server:
        cfg = load_config()
        server = cfg.get('server')
    if not server:
        print('Error: 首次登录请用 --server 指定服务器地址')
        sys.exit(1)
    server = server.rstrip('/')
    resp = requests.post(f'{server}/api/token', json={
        'account': args.account,
        'password': args.password,
    })
    if resp.status_code != 200:
        data = resp.json() if resp.headers.get('content-type', '').startswith('application/json') else {}
        print(f"Error: {data.get('error', f'HTTP {resp.status_code}')}")
        sys.exit(1)
    data = resp.json()
    cfg = load_config()
    cfg['server'] = server
    cfg['token'] = data['token']
    cfg['user'] = data.get('user', args.account)
    save_config(cfg)
    print(f"✓ 登录成功: {data.get('user', args.account)} @ {server}")
    print(f"  Token 已保存至 {CONFIG_PATH}")


def cmd_ls(args):
    cfg = load_config()
    server, headers = get_session(cfg)
    folder = (args.path or '').strip('/')
    resp = requests.get(f'{server}/api/files', headers=headers, params={'folder': folder})
    if resp.status_code != 200:
        print(f"Error: HTTP {resp.status_code} — {resp.text[:200]}")
        sys.exit(1)
    data = resp.json()
    print(f"  Folder: /{data['current_folder']}")
    folders = data.get('folders', [])
    files = data.get('files', [])
    print(f"  {len(folders)} subfolder(s), {len(files)} file(s)\n")
    for f in folders:
        print(f"  📁 {f['name']}/")
    if folders and files:
        print()
    if files:
        print(f"  {'ID':>6}  {'Name':<30}  {'Size':>10}  {'Uploaded'}")
        print(f"  {'─'*6}  {'─'*30}  {'─'*10}  {'─'*16}")
        for f in files:
            name = f['name'][:30]
            print(f"  {f['id']:>6}  {name:<30}  {f['human_size']:>10}  {f['uploaded_at']}")


def cmd_upload(args):
    cfg = load_config()
    server, headers = get_session(cfg)
    paths = args.paths
    if len(paths) < 2:
        print('Usage: upload <local_file_or_dir>... <remote_folder/>')
        sys.exit(1)

    remote_dest = paths[-1]
    local_sources = paths[:-1]

    if not remote_dest.endswith('/'):
        if len(local_sources) == 1 and os.path.isfile(local_sources[0]):
            remote_folder = os.path.dirname(remote_dest).strip('/')
            remote_name = os.path.basename(remote_dest)
            _upload_file(server, headers, local_sources[0], remote_folder, remote_name)
            return
        remote_dest += '/'

    remote_base = remote_dest.strip('/')
    existing_resp = requests.get(f'{server}/api/files', headers=headers, params={'folder': remote_base})
    remote_exists = existing_resp.status_code == 200 and (
        existing_resp.json().get('files') is not None
    )

    total = 0
    for src in local_sources:
        if os.path.isfile(src):
            _upload_file(server, headers, src, remote_base)
            total += 1
        elif os.path.isdir(src):
            dir_name = os.path.basename(os.path.normpath(src))
            if len(local_sources) == 1 and not remote_exists:
                prefix = remote_base
            else:
                prefix = f'{remote_base}/{dir_name}' if remote_base else dir_name
            for root, _dirs, fnames in os.walk(src):
                rel = os.path.relpath(root, src)
                folder = prefix if rel == '.' else f'{prefix}/{rel}'
                folder = folder.strip('/')
                for fname in fnames:
                    _upload_file(server, headers, os.path.join(root, fname), folder)
                    total += 1
        else:
            print(f"  ⚠ 跳过: {src} (不存在)")
    print(f"\n✓ 共上传 {total} 个文件")


class _ProgressFile:
    """Wraps a file object to report read progress.
    Supports seek/tell so requests can compute Content-Length."""
    __slots__ = ('_fp', '_cb')

    def __init__(self, fp, callback):
        self._fp = fp
        self._cb = callback

    def read(self, size=-1):
        data = self._fp.read(size)
        if data:
            self._cb(len(data))
        return data

    def seek(self, *a, **kw):
        return self._fp.seek(*a, **kw)

    def tell(self):
        return self._fp.tell()

    def fileno(self):
        return self._fp.fileno()


def _upload_file(server, headers, local_path, remote_folder, remote_name=None):
    fname = remote_name or os.path.basename(local_path)
    fsize = os.path.getsize(local_path)

    bar = ProgressBar(max(fsize, 1), desc=f'  ↑ {fname}')
    try:
        with open(local_path, 'rb') as fp:
            wrapped = _ProgressFile(fp, bar.update)
            resp = requests.post(
                f'{server}/api/upload',
                headers=headers,
                data={'folder': remote_folder},
                files={'files': (fname, wrapped)},
            )
        bar.finish()
        if resp.status_code == 200:
            rdata = resp.json()
            if rdata.get('rejected'):
                for n in rdata['rejected']:
                    print(f"    跳过(超限): {n}")
            elif not rdata.get('success', True):
                print(f"    Error: {resp.text[:200]}")
        else:
            print(f"    Error: HTTP {resp.status_code} — {resp.text[:200]}")
    except requests.exceptions.ConnectionError as e:
        bar.finish()
        print(f"    Error: 上传失败(连接被重置) — {e}")
    except Exception as e:
        bar.finish()
        print(f"    Error: {type(e).__name__}: {e}")


def cmd_download(args):
    cfg = load_config()
    server, headers = get_session(cfg)
    paths = args.paths
    if len(paths) < 2:
        print('Usage: download <remote_path>... <local_dest>')
        sys.exit(1)

    local_dest = paths[-1]
    remote_paths = paths[:-1]

    is_dir_dest = local_dest.endswith('/') or os.path.isdir(local_dest) or len(remote_paths) > 1
    if is_dir_dest:
        os.makedirs(local_dest.rstrip('/'), exist_ok=True)

    for rpath in remote_paths:
        rpath = rpath.strip('/')
        folder = os.path.dirname(rpath)
        name = os.path.basename(rpath)
        fid = _resolve_file_id(server, headers, folder, name)
        if not fid:
            print(f"  ⚠ 未找到: /{rpath}")
            continue
        if is_dir_dest:
            out = os.path.join(local_dest.rstrip('/'), name)
        else:
            out = local_dest
        _download_file(server, headers, fid, out)

    print(f"\n✓ 下载完成")


def _resolve_file_id(server, headers, folder, name):
    resp = requests.get(f'{server}/api/files', headers=headers, params={'folder': folder})
    if resp.status_code != 200:
        return None
    for f in resp.json().get('files', []):
        if f['name'] == name:
            return f['id']
    return None


def _download_file(server, headers, fid, dest):
    resp = requests.get(f'{server}/api/download/{fid}', headers=headers, stream=True)
    if resp.status_code != 200:
        print(f"    Error: HTTP {resp.status_code}")
        return
    total = int(resp.headers.get('Content-Length', 0))
    os.makedirs(os.path.dirname(os.path.abspath(dest)), exist_ok=True)
    fname = os.path.basename(dest)
    bar = ProgressBar(max(total, 1), desc=f'  ↓ {fname}')
    with open(dest, 'wb') as fp:
        for chunk in resp.iter_content(65536):
            fp.write(chunk)
            bar.update(len(chunk))
    bar.finish()


def cmd_rm(args):
    cfg = load_config()
    server, headers = get_session(cfg)
    for rpath in args.paths:
        rpath = rpath.strip('/')
        folder = os.path.dirname(rpath)
        name = os.path.basename(rpath)
        fid = _resolve_file_id(server, headers, folder, name)
        if not fid:
            print(f"  ⚠ 未找到: /{rpath}")
            continue
        resp = requests.delete(f'{server}/api/delete_file/{fid}', headers=headers)
        if resp.status_code == 200:
            print(f"  ✓ 已删除: /{rpath}")
        else:
            print(f"  ✗ 删除失败: /{rpath} — {resp.text[:200]}")


def cmd_mv(args):
    cfg = load_config()
    server, headers = get_session(cfg)
    paths = args.paths
    if len(paths) < 2:
        print('Usage: mv <remote_path>... <dest_folder/>')
        sys.exit(1)
    dest_folder = paths[-1].strip('/')
    for rpath in paths[:-1]:
        rpath = rpath.strip('/')
        folder = os.path.dirname(rpath)
        name = os.path.basename(rpath)
        fid = _resolve_file_id(server, headers, folder, name)
        if not fid:
            print(f"  ⚠ 未找到: /{rpath}")
            continue
        resp = requests.post(f'{server}/api/move_file/{fid}', headers=headers,
                             json={'folder': dest_folder})
        if resp.status_code == 200:
            print(f"  ✓ /{rpath} → /{dest_folder}/{name}")
        else:
            print(f"  ✗ 移动失败: {resp.text[:200]}")


def cmd_rename(args):
    cfg = load_config()
    server, headers = get_session(cfg)
    rpath = args.path.strip('/')
    folder = os.path.dirname(rpath)
    name = os.path.basename(rpath)
    fid = _resolve_file_id(server, headers, folder, name)
    if not fid:
        print(f"Error: 未找到 /{rpath}")
        sys.exit(1)
    resp = requests.post(f'{server}/api/rename_file/{fid}', headers=headers,
                         json={'name': args.new_name})
    if resp.status_code == 200:
        print(f"  ✓ {name} → {args.new_name}")
    else:
        print(f"  ✗ 重命名失败: {resp.text[:200]}")


def cmd_mkdir(args):
    cfg = load_config()
    server, headers = get_session(cfg)
    path = args.path.strip('/')
    resp = requests.post(f'{server}/api/new_folder', headers=headers, json={'path': path})
    if resp.status_code == 200:
        print(f"  ✓ 已创建文件夹: /{path}")
    else:
        data = resp.json() if resp.headers.get('content-type', '').startswith('application/json') else {}
        print(f"  ✗ {data.get('error', resp.text[:200])}")


# ── Main ──────────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(prog='cli.py', description='RocCloud CLI')
    sub = parser.add_subparsers(dest='command')

    p_login = sub.add_parser('login', help='登录获取 Token')
    p_login.add_argument('account', help='用户名或邮箱')
    p_login.add_argument('password', help='密码')
    p_login.add_argument('-s', '--server', help='服务器地址 (如 http://host:5000)')

    p_ls = sub.add_parser('ls', help='列出文件')
    p_ls.add_argument('path', nargs='?', default='', help='远程文件夹路径')

    p_upload = sub.add_parser('upload', help='上传文件')
    p_upload.add_argument('paths', nargs='+', help='<local_src>... <remote_dest/>')

    p_download = sub.add_parser('download', help='下载文件')
    p_download.add_argument('paths', nargs='+', help='<remote_path>... <local_dest>')

    p_rm = sub.add_parser('rm', help='删除文件')
    p_rm.add_argument('paths', nargs='+', help='远程文件路径')

    p_mv = sub.add_parser('mv', help='移动文件')
    p_mv.add_argument('paths', nargs='+', help='<remote_path>... <dest_folder/>')

    p_rename = sub.add_parser('rename', help='重命名文件')
    p_rename.add_argument('path', help='远程文件路径')
    p_rename.add_argument('new_name', help='新文件名')

    p_mkdir = sub.add_parser('mkdir', help='创建文件夹')
    p_mkdir.add_argument('path', help='文件夹路径')

    args = parser.parse_args()
    if not args.command:
        parser.print_help()
        sys.exit(0)

    cmds = {
        'login': cmd_login, 'ls': cmd_ls, 'upload': cmd_upload,
        'download': cmd_download, 'rm': cmd_rm, 'mv': cmd_mv,
        'rename': cmd_rename, 'mkdir': cmd_mkdir,
    }
    cmds[args.command](args)


if __name__ == '__main__':
    main()
