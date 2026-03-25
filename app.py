import os
import uuid
import hashlib
import string
import random
import smtplib
import threading
from email.mime.text import MIMEText
from email.mime.multipart import MIMEMultipart
from datetime import datetime, timedelta, timezone

_tz_local = timezone(timedelta(hours=8))

def _now():
    return datetime.now(_tz_local).replace(tzinfo=None)
from functools import wraps

from flask import (
    Flask, render_template, request, redirect, url_for,
    flash, jsonify, send_from_directory, send_file, abort, g,
)
from flask_sqlalchemy import SQLAlchemy
from flask_login import (
    LoginManager, UserMixin, login_user, logout_user,
    login_required, current_user,
)
from werkzeug.security import generate_password_hash, check_password_hash
from werkzeug.utils import secure_filename
from itsdangerous import URLSafeTimedSerializer, BadSignature, SignatureExpired

app = Flask(__name__)

def _get_secret_key():
    env_key = os.environ.get('SECRET_KEY', '')
    if env_key:
        return env_key
    key_file = os.path.join(os.path.dirname(os.path.abspath(__file__)), '.secret_key')
    if os.path.exists(key_file):
        with open(key_file, 'r') as f:
            return f.read().strip()
    key = os.urandom(32).hex()
    with open(key_file, 'w') as f:
        f.write(key)
    return key

app.config['SECRET_KEY'] = _get_secret_key()
app.config['SQLALCHEMY_DATABASE_URI'] = 'sqlite:///clouddrive.db'
app.config['SQLALCHEMY_TRACK_MODIFICATIONS'] = False
app.config['MAX_CONTENT_LENGTH'] = 2 * 1024 * 1024 * 1024  # 2 GB hard ceiling
app.config['MAX_FORM_MEMORY_SIZE'] = None  # disable Werkzeug 3.1 default 500KB limit for multipart parsing
app.config['UPLOAD_FOLDER'] = os.path.join(app.root_path, 'static', 'uploads')

# ── SMTP Config ──────────────────────────────────────────────────────────
SMTP_SERVER = os.environ.get('SMTP_SERVER', 'smtp.qq.com')
SMTP_PORT = int(os.environ.get('SMTP_PORT', '465'))
SMTP_USER = os.environ.get('SMTP_USER', '')
SMTP_PASS = os.environ.get('SMTP_PASS', '')
SMTP_FROM_NAME = os.environ.get('SMTP_FROM_NAME', 'RocCloud')

db = SQLAlchemy(app)
login_manager = LoginManager(app)
login_manager.login_view = 'login'
login_manager.login_message = '请先登录'
login_manager.login_message_category = 'error'

# Disable strong session protection so that the same account can be
# logged in from multiple locations / devices simultaneously.
login_manager.session_protection = None


# ── Models ────────────────────────────────────────────────────────────────

class User(UserMixin, db.Model):
    id = db.Column(db.Integer, primary_key=True)
    username = db.Column(db.String(80), unique=True, nullable=False)
    email = db.Column(db.String(120), unique=True, nullable=False)
    password_hash = db.Column(db.String(256), nullable=False)
    is_admin = db.Column(db.Boolean, default=False)
    is_disabled = db.Column(db.Boolean, default=False)
    last_login_ip = db.Column(db.String(64))
    last_login_at = db.Column(db.DateTime)
    created_at = db.Column(db.DateTime, default=_now)
    files = db.relationship('File', backref='owner_user', lazy='dynamic')
    folders = db.relationship('Folder', backref='owner_user', lazy='dynamic')

    def set_password(self, password):
        self.password_hash = generate_password_hash(password)

    def check_password(self, password):
        return check_password_hash(self.password_hash, password)


class FileBlob(db.Model):
    """Content-addressable store: one physical file per unique SHA-256."""
    __tablename__ = 'file_blob'
    id = db.Column(db.Integer, primary_key=True)
    sha256 = db.Column(db.String(64), unique=True, nullable=False, index=True)
    stored_name = db.Column(db.String(256), unique=True, nullable=False)
    size = db.Column(db.BigInteger, nullable=False)
    ref_count = db.Column(db.Integer, nullable=False, default=1)


class File(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    original_name = db.Column(db.String(256), nullable=False)
    stored_name = db.Column(db.String(256), unique=True, nullable=False)
    size = db.Column(db.BigInteger, nullable=False)
    mime_type = db.Column(db.String(128))
    folder = db.Column(db.String(512), default='')
    uploaded_at = db.Column(db.DateTime, default=_now)
    user_id = db.Column(db.Integer, db.ForeignKey('user.id'), nullable=False)
    blob_id = db.Column(db.Integer, db.ForeignKey('file_blob.id'), nullable=True)
    blob = db.relationship('FileBlob')


class Folder(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    path = db.Column(db.String(512), nullable=False)
    user_id = db.Column(db.Integer, db.ForeignKey('user.id'), nullable=False)
    created_at = db.Column(db.DateTime, default=_now)
    __table_args__ = (db.UniqueConstraint('path', 'user_id', name='uq_folder_path_user'),)


class AllowedIP(db.Model):
    __tablename__ = 'allowed_ip'
    id = db.Column(db.Integer, primary_key=True)
    ip = db.Column(db.String(64), nullable=False)
    label = db.Column(db.String(128))
    created_at = db.Column(db.DateTime, default=_now)


class Share(db.Model):
    id = db.Column(db.Integer, primary_key=True)
    code = db.Column(db.String(16), unique=True, nullable=False)
    passcode = db.Column(db.String(4), nullable=False)
    user_id = db.Column(db.Integer, db.ForeignKey('user.id'), nullable=False)
    file_id = db.Column(db.Integer, db.ForeignKey('file.id'), nullable=True)
    folder_path = db.Column(db.String(512), nullable=True)
    snap_name = db.Column(db.String(256), default='')
    snap_folder = db.Column(db.String(512), default='')
    expires_at = db.Column(db.DateTime, nullable=False)
    created_at = db.Column(db.DateTime, default=_now)

    owner = db.relationship('User', backref='shares')
    file = db.relationship('File')

    @property
    def is_expired(self):
        return _now() > self.expires_at

    @property
    def is_folder(self):
        return self.file_id is None


class SystemConfig(db.Model):
    __tablename__ = 'system_config'
    key = db.Column(db.String(64), primary_key=True)
    value = db.Column(db.Text, nullable=False)

    @staticmethod
    def get(key, default=None):
        row = db.session.get(SystemConfig, key)
        return row.value if row else default

    @staticmethod
    def set(key, value):
        row = db.session.get(SystemConfig, key)
        if row:
            row.value = str(value)
        else:
            db.session.add(SystemConfig(key=key, value=str(value)))
        db.session.commit()


DEFAULT_MAX_FILE_SIZE_MB = 500


def get_max_file_size_mb():
    val = SystemConfig.get('max_file_size_mb')
    return int(val) if val else DEFAULT_MAX_FILE_SIZE_MB


@login_manager.user_loader
def load_user(user_id):
    return db.session.get(User, int(user_id))


# ── Helpers ───────────────────────────────────────────────────────────────

def get_client_ip():
    return request.headers.get('X-Forwarded-For', request.remote_addr or '').split(',')[0].strip()


def human_size(size_bytes):
    for unit in ('B', 'KB', 'MB', 'GB', 'TB'):
        if size_bytes < 1024:
            return f'{size_bytes:.1f} {unit}'
        size_bytes /= 1024
    return f'{size_bytes:.1f} PB'


TEXT_MIMES = {
    'application/json', 'application/javascript', 'application/xml',
    'application/x-yaml', 'application/x-sh', 'application/x-python',
    'application/x-perl', 'application/x-ruby', 'application/sql',
    'application/toml', 'application/x-httpd-php',
}
TEXT_EXTENSIONS = {
    '.txt', '.log', '.md', '.csv', '.ini', '.cfg', '.conf', '.yml', '.yaml',
    '.json', '.xml', '.html', '.htm', '.css', '.js', '.ts', '.jsx', '.tsx',
    '.py', '.sh', '.bash', '.zsh', '.fish', '.bat', '.cmd', '.ps1',
    '.c', '.h', '.cpp', '.hpp', '.java', '.go', '.rs', '.rb', '.pl',
    '.php', '.lua', '.r', '.sql', '.swift', '.kt', '.scala', '.groovy',
    '.toml', '.env', '.gitignore', '.dockerfile', '.makefile',
}


def file_category(mime, filename=''):
    if not mime:
        mime = ''
    if mime.startswith('image/'):
        return 'image'
    if mime.startswith('video/'):
        return 'video'
    if mime.startswith('audio/'):
        return 'audio'
    if 'pdf' in mime:
        return 'pdf'
    if mime.startswith('text/') or mime in TEXT_MIMES:
        return 'text'
    ext = os.path.splitext(filename)[1].lower() if filename else ''
    if ext in TEXT_EXTENSIONS:
        return 'text'
    return 'other'


def save_upload(file_obj, user_id):
    """Save an uploaded file with content-addressable dedup.

    Returns (blob, stored_name, size) where blob is the FileBlob instance
    and stored_name is a unique per-File identifier kept for DB uniqueness.
    """
    ext = os.path.splitext(file_obj.filename)[1].lower()
    stored_name = uuid.uuid4().hex + ext  # unique per File record

    temp_dir = os.path.join(app.config['UPLOAD_FOLDER'], '_temp')
    os.makedirs(temp_dir, exist_ok=True)
    temp_path = os.path.join(temp_dir, stored_name)

    h = hashlib.sha256()
    try:
        with open(temp_path, 'wb') as out:
            while True:
                chunk = file_obj.read(65536)
                if not chunk:
                    break
                h.update(chunk)
                out.write(chunk)
        sha256 = h.hexdigest()
        size = os.path.getsize(temp_path)

        blob = FileBlob.query.filter_by(sha256=sha256).first()
        if blob:
            blob.ref_count += 1
            os.remove(temp_path)
            return blob, stored_name, size

        blob_stored = sha256[:2] + '/' + sha256 + ext
        blob_dir = os.path.join(app.config['UPLOAD_FOLDER'], '_blobs', sha256[:2])
        os.makedirs(blob_dir, exist_ok=True)
        final_path = os.path.join(blob_dir, sha256 + ext)

        if os.path.exists(final_path):
            os.remove(temp_path)
        else:
            os.rename(temp_path, final_path)

        blob = FileBlob(sha256=sha256, stored_name=blob_stored, size=size, ref_count=1)
        db.session.add(blob)
        db.session.flush()
        return blob, stored_name, size
    except Exception:
        if os.path.exists(temp_path):
            os.remove(temp_path)
        raise


def get_file_path(f):
    """Resolve a File record to its physical path on disk."""
    if f.blob_id and f.blob:
        return os.path.join(app.config['UPLOAD_FOLDER'], '_blobs', f.blob.stored_name)
    return os.path.join(app.config['UPLOAD_FOLDER'], str(f.user_id), f.stored_name)


def get_file_url(f):
    """Get the static URL for a File record."""
    if f.blob_id and f.blob:
        return url_for('static', filename='uploads/_blobs/' + f.blob.stored_name)
    return url_for('static', filename=f'uploads/{f.user_id}/{f.stored_name}')


def release_file_blob(f):
    """Decrement blob ref_count; delete physical file when it reaches 0."""
    if f.blob_id and f.blob:
        blob = f.blob
        blob.ref_count -= 1
        if blob.ref_count <= 0:
            path = os.path.join(app.config['UPLOAD_FOLDER'], '_blobs', blob.stored_name)
            if os.path.exists(path):
                os.remove(path)
            db.session.delete(blob)
    else:
        path = os.path.join(app.config['UPLOAD_FOLDER'], str(f.user_id), f.stored_name)
        if os.path.exists(path):
            os.remove(path)


# ── Token Auth ────────────────────────────────────────────────────────────

_token_serializer = URLSafeTimedSerializer(app.config['SECRET_KEY'])
TOKEN_MAX_AGE = 7 * 24 * 3600  # 7 days


def generate_api_token(user_id):
    return _token_serializer.dumps({'uid': user_id}, salt='api-token')


def verify_api_token(token):
    try:
        data = _token_serializer.loads(token, salt='api-token', max_age=TOKEN_MAX_AGE)
        return db.session.get(User, data['uid'])
    except (BadSignature, SignatureExpired, KeyError):
        return None


def api_login_required(fn):
    """Accept both session cookie (web UI) and Bearer token (CLI)."""
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if current_user.is_authenticated:
            return fn(*args, **kwargs)
        auth = request.headers.get('Authorization', '')
        if auth.startswith('Bearer '):
            user = verify_api_token(auth[7:])
            if user and not user.is_disabled:
                g.api_user = user
                return fn(*args, **kwargs)
        return jsonify({'error': '未授权，请先登录'}), 401
    return wrapper


def get_api_user():
    """Return the authenticated user for API calls (session or token)."""
    if current_user.is_authenticated:
        return current_user
    return getattr(g, 'api_user', None)


OPEN_ENDPOINTS = {'login', 'static', 'ip_blocked', 'api_token'}


# ── JSON Error Handlers ──────────────────────────────────────────────────

@app.errorhandler(400)
def error_400(e):
    app.logger.warning('400 Bad Request: %s — %s', request.url, e)
    if request.path.startswith('/api/'):
        return jsonify({'error': f'请求无效: {e}'}), 400
    return e

@app.errorhandler(413)
def error_413(e):
    if request.path.startswith('/api/'):
        return jsonify({'error': f'文件过大，超出上传限制'}), 413
    return e

@app.errorhandler(500)
def error_500(e):
    if request.path.startswith('/api/'):
        return jsonify({'error': '服务器内部错误'}), 500
    return e


# ── WSGI body-drain middleware ────────────────────────────────────────────
# Werkzeug's dev-server cleanup tries to drain unread request data with a
# 10 ms select() timeout.  On localhost the data is in loopback buffers
# and drains instantly; over a real network (especially to macOS clients)
# the timeout expires, the socket is closed with unread bytes, and the OS
# sends TCP RST → the client sees "Connection reset by peer".
#
# Fix: wrap wsgi.input with _TrackedInput to count every byte consumed.
# After the WSGI app finishes but BEFORE the response iterator is
# returned to Werkzeug's execute(), exhaust remaining bytes with blocking
# reads (no timeout).  This runs before Werkzeug's own 10 ms socket
# drain, so there is no desync between the byte counter and the stream.

class _TrackedInput:
    """Thin proxy around wsgi.input that counts consumed bytes."""
    __slots__ = ('_stream', '_remaining')

    def __init__(self, stream, content_length):
        self._stream = stream
        self._remaining = content_length

    def read(self, size=-1):
        if self._remaining <= 0:
            return b''
        if size < 0 or size > self._remaining:
            size = self._remaining
        data = self._stream.read(size)
        self._remaining -= len(data)
        return data

    def readline(self, size=-1):
        if self._remaining <= 0:
            return b''
        if size < 0 or size > self._remaining:
            size = self._remaining
        data = self._stream.readline(size)
        self._remaining -= len(data)
        return data

    def readlines(self, hint=-1):
        lines = []
        while self._remaining > 0:
            line = self.readline()
            if not line:
                break
            lines.append(line)
        return lines

    def __iter__(self):
        while self._remaining > 0:
            line = self.readline()
            if not line:
                break
            yield line

    def exhaust(self):
        while self._remaining > 0:
            if not self.read(1 << 16):
                break


class _DrainMiddleware:
    """WSGI middleware: ensures unread request body is consumed before the
    response iterator is returned, preventing TCP RST on remote connections."""

    def __init__(self, wsgi_app):
        self._app = wsgi_app

    def __call__(self, environ, start_response):
        cl = int(environ.get('CONTENT_LENGTH') or 0)
        raw = environ.get('wsgi.input')
        tracker = _TrackedInput(raw, cl) if cl > 0 and raw else None
        if tracker:
            environ['wsgi.input'] = tracker
        try:
            return self._app(environ, start_response)
        finally:
            if tracker:
                try:
                    tracker.exhaust()
                except Exception:
                    pass

app.wsgi_app = _DrainMiddleware(app.wsgi_app)


# ── IP Whitelist Middleware ───────────────────────────────────────────────

@app.before_request
def check_ip_whitelist():
    if request.path.startswith('/static'):
        return
    allowed = AllowedIP.query.all()
    if not allowed:
        return
    client_ip = get_client_ip()
    allowed_ips = {a.ip for a in allowed}
    if client_ip in allowed_ips:
        return
    if current_user.is_authenticated and current_user.is_admin:
        return
    auth = request.headers.get('Authorization', '')
    if auth.startswith('Bearer '):
        user = verify_api_token(auth[7:])
        if user and user.is_admin:
            return
    if request.endpoint in OPEN_ENDPOINTS:
        return
    if request.path.startswith('/s/') or request.path.startswith('/api/share/'):
        return
    if request.path == '/login':
        return
    return render_template('ip_blocked.html', ip=client_ip), 403


# ── Token API ─────────────────────────────────────────────────────────────

@app.route('/api/token', methods=['POST'])
def api_token():
    data = request.get_json(silent=True) or {}
    account = data.get('account', '').strip()
    password = data.get('password', '')
    if not account or not password:
        return jsonify({'error': '请提供账号和密码'}), 400
    user = User.query.filter(
        (User.username == account) | (User.email == account)
    ).first()
    if not user or not user.check_password(password):
        return jsonify({'error': '账号或密码错误'}), 401
    if user.is_disabled:
        return jsonify({'error': '账号已被禁用'}), 403
    token = generate_api_token(user.id)
    return jsonify({'token': token, 'user': user.username, 'user_id': user.id})


@app.route('/api/download/<int:fid>')
@api_login_required
def api_download(fid):
    user = get_api_user()
    f = File.query.get_or_404(fid)
    if f.user_id != user.id and not user.is_admin:
        abort(403)
    path = get_file_path(f)
    if not os.path.exists(path):
        return jsonify({'error': '文件不存在'}), 404
    return send_file(path, as_attachment=True, download_name=f.original_name)


# ── Email & Verification Code ────────────────────────────────────────────

_code_store = {}   # {email: {'code': str, 'expires': datetime, 'purpose': str}}
_code_lock = threading.Lock()
_CODE_EXPIRY_MINUTES = 10
_CODE_COOLDOWN_SECONDS = 60


def _smtp_login(srv):
    """Login using AUTH LOGIN to get clean error on failure."""
    import base64
    srv.ehlo_or_helo_if_needed()
    code, resp = srv.docmd('AUTH', 'LOGIN')
    if code != 334:
        raise smtplib.SMTPAuthenticationError(code, resp)
    code, resp = srv.docmd(base64.b64encode(SMTP_USER.encode()).decode())
    if code != 334:
        raise smtplib.SMTPAuthenticationError(code, resp)
    code, resp = srv.docmd(base64.b64encode(SMTP_PASS.encode()).decode())
    if code != 235:
        raise smtplib.SMTPAuthenticationError(code, resp)


def _send_email(to_addr, subject, html_body):
    """Send an email via SMTP in a background thread."""
    import ssl as _ssl

    def _do_send():
        msg = MIMEMultipart('alternative')
        msg['From'] = f'{SMTP_FROM_NAME} <{SMTP_USER}>'
        msg['To'] = to_addr
        msg['Subject'] = subject
        msg.attach(MIMEText(html_body, 'html', 'utf-8'))

        attempts = [
            ('SSL', SMTP_PORT),
            ('STARTTLS', 587),
        ]
        if SMTP_PORT != 465:
            attempts.append(('SSL', 465))
        seen = set()
        for method, port in attempts:
            key = (method, port)
            if key in seen:
                continue
            seen.add(key)
            srv = None
            try:
                ctx = _ssl.create_default_context()
                if method == 'SSL':
                    srv = smtplib.SMTP_SSL(SMTP_SERVER, port, timeout=15,
                                           context=ctx)
                else:
                    srv = smtplib.SMTP(SMTP_SERVER, port, timeout=15)
                    srv.ehlo()
                    srv.starttls(context=ctx)
                    srv.ehlo()
                _smtp_login(srv)
                srv.sendmail(SMTP_USER, [to_addr], msg.as_string())
                srv.quit()
                return
            except smtplib.SMTPAuthenticationError as e:
                print(f' * [SMTP] 认证失败: {e.smtp_code} {e.smtp_error}')
                print(f' * [SMTP] 请检查: 1) QQ邮箱已开启SMTP服务  '
                      f'2) 授权码正确  3) https://service.mail.qq.com/detail/0/310')
                try:
                    if srv: srv.close()
                except Exception:
                    pass
                return
            except Exception as e:
                print(f' * [SMTP] {method}:{port} -> {to_addr}: {e}')
                try:
                    if srv: srv.close()
                except Exception:
                    pass
        print(f' * [SMTP] 所有发送方式均失败 ({to_addr})')

    threading.Thread(target=_do_send, daemon=True).start()


def _generate_code():
    return ''.join(random.choices(string.digits, k=6))


def _make_code_email(code, purpose):
    action = '注册账号' if purpose == 'register' else '重置密码'
    return f'''
    <div style="max-width:420px;margin:40px auto;font-family:-apple-system,sans-serif;
                background:#fff;border-radius:12px;overflow:hidden;
                box-shadow:0 2px 12px rgba(0,0,0,.08)">
        <div style="background:linear-gradient(135deg,#667eea,#764ba2);
                    padding:24px;text-align:center;color:#fff">
            <h2 style="margin:0;font-size:20px">RocCloud 验证码</h2>
        </div>
        <div style="padding:28px 24px;text-align:center">
            <p style="color:#555;margin:0 0 20px">您正在进行 <strong>{action}</strong> 操作，验证码为：</p>
            <div style="font-size:32px;font-weight:700;letter-spacing:.3em;
                        color:#4f46e5;padding:12px;background:#eef2ff;
                        border-radius:8px;display:inline-block">{code}</div>
            <p style="color:#999;font-size:13px;margin:20px 0 0">
                验证码 {_CODE_EXPIRY_MINUTES} 分钟内有效，请勿泄露给他人。
            </p>
        </div>
    </div>'''


@app.route('/api/send_code', methods=['POST'])
def api_send_code():
    if not SMTP_USER or not SMTP_PASS:
        return jsonify({'error': '邮件服务未配置，请联系管理员设置SMTP'}), 500

    data = request.get_json() or {}
    email = (data.get('email') or '').strip().lower()
    purpose = data.get('purpose', 'register')

    if not email or '@' not in email:
        return jsonify({'error': '请输入有效的邮箱地址'}), 400
    if purpose not in ('register', 'reset'):
        return jsonify({'error': '无效的用途'}), 400

    if purpose == 'register':
        if User.query.filter_by(email=email).first():
            return jsonify({'error': '该邮箱已被注册'}), 400
    elif purpose == 'reset':
        if not User.query.filter_by(email=email).first():
            return jsonify({'error': '该邮箱未注册'}), 400

    with _code_lock:
        existing = _code_store.get(email)
        if existing and (_now() - existing.get('sent_at', _now())).total_seconds() < _CODE_COOLDOWN_SECONDS:
            return jsonify({'error': '发送过于频繁，请稍后再试'}), 429

    code = _generate_code()
    with _code_lock:
        _code_store[email] = {
            'code': code,
            'expires': _now() + timedelta(minutes=_CODE_EXPIRY_MINUTES),
            'purpose': purpose,
            'sent_at': _now(),
        }

    subject = f'RocCloud 验证码：{code}'
    _send_email(email, subject, _make_code_email(code, purpose))
    return jsonify({'message': '验证码已发送到您的邮箱'})


def _verify_code(email, code, purpose):
    """Check a verification code. Returns (ok, error_msg)."""
    email = email.strip().lower()
    with _code_lock:
        entry = _code_store.get(email)
    if not entry or entry['purpose'] != purpose:
        return False, '请先获取验证码'
    if _now() > entry['expires']:
        return False, '验证码已过期，请重新获取'
    if entry['code'] != code.strip():
        return False, '验证码错误'
    with _code_lock:
        _code_store.pop(email, None)
    return True, ''


@app.route('/api/reset_password', methods=['POST'])
def api_reset_password():
    data = request.get_json() or {}
    email = (data.get('email') or '').strip().lower()
    code = (data.get('code') or '').strip()
    new_password = data.get('password', '')

    if not email or not code or not new_password:
        return jsonify({'error': '请填写所有字段'}), 400
    if len(new_password) < 6:
        return jsonify({'error': '密码至少需要6位'}), 400

    ok, err = _verify_code(email, code, 'reset')
    if not ok:
        return jsonify({'error': err}), 400

    user = User.query.filter_by(email=email).first()
    if not user:
        return jsonify({'error': '用户不存在'}), 404

    user.set_password(new_password)
    db.session.commit()
    return jsonify({'message': '密码重置成功，请使用新密码登录'})


# ── Auth Routes ───────────────────────────────────────────────────────────

@app.route('/login', methods=['GET', 'POST'])
def login():
    if current_user.is_authenticated:
        return redirect(url_for('drive'))

    if request.method == 'POST':
        action = request.form.get('action', 'login')

        if action == 'register':
            username = request.form.get('username', '').strip()
            email = request.form.get('email', '').strip().lower()
            password = request.form.get('password', '')
            code = request.form.get('code', '').strip()

            if not username or not email or not password or not code:
                flash('请填写所有字段（包括验证码）', 'error')
                return redirect(url_for('login'))
            if len(password) < 6:
                flash('密码至少需要6位', 'error')
                return redirect(url_for('login'))
            if User.query.filter((User.username == username) | (User.email == email)).first():
                flash('用户名或邮箱已被注册', 'error')
                return redirect(url_for('login'))

            ok, err = _verify_code(email, code, 'register')
            if not ok:
                flash(err, 'error')
                return redirect(url_for('login'))

            user = User(username=username, email=email)
            user.set_password(password)
            db.session.add(user)
            db.session.commit()
            flash('注册成功，请登录', 'success')
            return redirect(url_for('login'))

        username = request.form.get('username', '').strip()
        password = request.form.get('password', '')
        user = User.query.filter(
            (User.username == username) | (User.email == username)
        ).first()

        if not user or not user.check_password(password):
            flash('用户名或密码错误', 'error')
            return redirect(url_for('login'))
        if user.is_disabled:
            flash('账号已被禁用，请联系管理员', 'error')
            return redirect(url_for('login'))

        # Multi-location login: login_user does NOT invalidate other sessions.
        # Each browser/device keeps its own independent session cookie.
        login_user(user, remember=True)
        user.last_login_ip = get_client_ip()
        user.last_login_at = _now()
        db.session.commit()

        return redirect(request.args.get('next') or url_for('drive'))

    return render_template('login.html')


@app.route('/logout')
@login_required
def logout():
    logout_user()
    flash('已退出登录', 'success')
    return redirect(url_for('login'))


# ── Drive Routes ──────────────────────────────────────────────────────────

@app.route('/')
def index():
    if current_user.is_authenticated:
        return redirect(url_for('drive'))
    return redirect(url_for('login'))


@app.route('/drive')
@login_required
def drive():
    return render_template('drive.html')


@app.route('/admin')
@login_required
def admin():
    if not current_user.is_admin:
        abort(403)
    return render_template('admin.html')


# ── File API ──────────────────────────────────────────────────────────────

@app.route('/api/files')
@api_login_required
def api_files():
    user = get_api_user()
    folder = request.args.get('folder', '')
    possible_folders = {folder}
    if folder:
        possible_folders.add('/' + folder.lstrip('/'))
        possible_folders.add(folder.lstrip('/'))
    files = File.query.filter(
        File.user_id == user.id,
        File.folder.in_(possible_folders)
    ).all()

    db_folders = Folder.query.filter_by(user_id=user.id).all()
    all_folder_paths = set()
    for f in db_folders:
        p = f.path.strip('/')
        if p:
            all_folder_paths.add(p)
    for f in File.query.filter_by(user_id=user.id).all():
        p = f.folder.strip('/') if f.folder else ''
        if p:
            all_folder_paths.add(p)

    if folder:
        prefix = folder.rstrip('/') + '/'
        sub = sorted({p[len(prefix):].split('/')[0] for p in all_folder_paths if p.startswith(prefix) and p != folder})
        sub_folders = [{'name': s, 'path': prefix + s} for s in sub if s]
    else:
        top = sorted({p.split('/')[0] for p in all_folder_paths if p})
        sub_folders = [{'name': t, 'path': t} for t in top if t]

    return jsonify({
        'files': [{
            'id': f.id,
            'name': f.original_name,
            'size': f.size,
            'human_size': human_size(f.size),
            'mime_type': f.mime_type,
            'category': file_category(f.mime_type, f.original_name),
            'folder': f.folder,
            'uploaded_at': f.uploaded_at.strftime('%Y-%m-%d %H:%M') if f.uploaded_at else '',
            'url': get_file_url(f),
        } for f in files],
        'folders': sub_folders,
        'current_folder': folder,
        'all_folders': sorted(all_folder_paths),
    })


@app.route('/api/files_by_type')
@api_login_required
def api_files_by_type():
    user = get_api_user()
    category = request.args.get('category', '')
    all_files = File.query.filter_by(user_id=user.id).all()
    files = [f for f in all_files if file_category(f.mime_type, f.original_name) == category]
    return jsonify({
        'files': [{
            'id': f.id,
            'name': f.original_name,
            'size': f.size,
            'human_size': human_size(f.size),
            'mime_type': f.mime_type,
            'category': file_category(f.mime_type, f.original_name),
            'folder': f.folder,
            'uploaded_at': f.uploaded_at.strftime('%Y-%m-%d %H:%M') if f.uploaded_at else '',
            'url': get_file_url(f),
        } for f in files],
        'category': category,
    })


@app.route('/api/file_stats')
@api_login_required
def api_file_stats():
    user = get_api_user()
    all_files = File.query.filter_by(user_id=user.id).all()
    counts = {}
    for f in all_files:
        cat = file_category(f.mime_type, f.original_name)
        counts[cat] = counts.get(cat, 0) + 1
    return jsonify({'counts': counts, 'total': len(all_files)})


@app.route('/api/search')
@api_login_required
def api_search():
    user = get_api_user()
    q = request.args.get('q', '').strip()
    if not q:
        return jsonify({'files': [], 'query': ''})
    files = File.query.filter(
        File.user_id == user.id,
        File.original_name.ilike(f'%{q}%')
    ).order_by(File.uploaded_at.desc()).limit(200).all()
    return jsonify({
        'files': [{
            'id': f.id,
            'name': f.original_name,
            'size': f.size,
            'human_size': human_size(f.size),
            'mime_type': f.mime_type,
            'category': file_category(f.mime_type, f.original_name),
            'folder': f.folder,
            'uploaded_at': f.uploaded_at.strftime('%Y-%m-%d %H:%M') if f.uploaded_at else '',
            'url': get_file_url(f),
        } for f in files],
        'query': q,
    })


@app.route('/api/preview_text/<int:fid>')
@api_login_required
def api_preview_text(fid):
    user = get_api_user()
    f = File.query.get_or_404(fid)
    if f.user_id != user.id and not user.is_admin:
        abort(403)
    path = get_file_path(f)
    if not os.path.exists(path):
        return jsonify({'error': '文件不存在'}), 404
    max_size = 2 * 1024 * 1024
    if f.size > max_size:
        return jsonify({'content': '（文件过大，无法预览，请下载查看）', 'truncated': True})
    try:
        with open(path, 'r', encoding='utf-8', errors='replace') as fp:
            content = fp.read()
        return jsonify({'content': content, 'truncated': False})
    except Exception:
        return jsonify({'error': '无法读取文件'}), 400


@app.route('/api/upload_limit')
@api_login_required
def api_upload_limit():
    return jsonify({'max_file_size_mb': get_max_file_size_mb()})


@app.route('/api/upload', methods=['POST'])
@api_login_required
def api_upload():
    user = get_api_user()
    folder = request.form.get('folder', '')
    max_bytes = get_max_file_size_mb() * 1024 * 1024
    uploaded = []
    rejected = []
    for f in request.files.getlist('files'):
        if not f.filename:
            continue
        f.seek(0, 2)
        fsize = f.tell()
        f.seek(0)
        if fsize > max_bytes:
            rejected.append(f.filename)
            continue
        mime = f.content_type or 'application/octet-stream'
        blob, stored_name, size = save_upload(f, user.id)
        rec = File(
            original_name=f.filename,
            stored_name=stored_name,
            size=size,
            mime_type=mime,
            folder=folder,
            user_id=user.id,
            blob_id=blob.id,
        )
        db.session.add(rec)
        uploaded.append(rec.original_name)
    db.session.commit()
    msg = f'已上传 {len(uploaded)} 个文件'
    if rejected:
        limit = get_max_file_size_mb()
        msg += f'，{len(rejected)} 个文件超过 {limit}MB 限制被跳过'
    return jsonify({'message': msg, 'files': uploaded, 'rejected': rejected})


@app.route('/api/delete_file/<int:fid>', methods=['DELETE'])
@api_login_required
def api_delete_file(fid):
    user = get_api_user()
    f = File.query.get_or_404(fid)
    if f.user_id != user.id and not user.is_admin:
        abort(403)
    release_file_blob(f)
    db.session.delete(f)
    db.session.commit()
    return jsonify({'message': '文件已删除'})


@app.route('/api/rename_file/<int:fid>', methods=['POST'])
@api_login_required
def api_rename_file(fid):
    user = get_api_user()
    f = File.query.get_or_404(fid)
    if f.user_id != user.id:
        abort(403)
    data = request.get_json()
    new_name = data.get('name', '').strip()
    if not new_name:
        return jsonify({'error': '文件名不能为空'}), 400
    f.original_name = new_name
    db.session.commit()
    return jsonify({'message': '重命名成功'})


@app.route('/api/move_file/<int:fid>', methods=['POST'])
@api_login_required
def api_move_file(fid):
    user = get_api_user()
    f = File.query.get_or_404(fid)
    if f.user_id != user.id:
        abort(403)
    data = request.get_json()
    f.folder = data.get('folder', '')
    db.session.commit()
    return jsonify({'message': '移动成功'})


@app.route('/api/batch_delete', methods=['POST'])
@api_login_required
def api_batch_delete():
    user = get_api_user()
    data = request.get_json()
    ids = data.get('ids', [])
    deleted = 0
    for fid in ids:
        f = File.query.get(fid)
        if f and f.user_id == user.id:
            release_file_blob(f)
            db.session.delete(f)
            deleted += 1
    db.session.commit()
    return jsonify({'message': f'已删除 {deleted} 个文件'})


@app.route('/api/batch_move', methods=['POST'])
@api_login_required
def api_batch_move():
    user = get_api_user()
    data = request.get_json()
    ids = data.get('ids', [])
    folder = data.get('folder', '')
    moved = 0
    for fid in ids:
        f = File.query.get(fid)
        if f and f.user_id == user.id:
            f.folder = folder
            moved += 1
    db.session.commit()
    return jsonify({'message': f'已移动 {moved} 个文件'})


# ── Folder API ────────────────────────────────────────────────────────────

@app.route('/api/new_folder', methods=['POST'])
@api_login_required
def api_new_folder():
    user = get_api_user()
    data = request.get_json()
    path = data.get('path', '').strip().strip('/')
    if not path:
        return jsonify({'error': '文件夹名不能为空'}), 400
    existing = Folder.query.filter(
        Folder.user_id == user.id,
        db.or_(Folder.path == path, Folder.path == '/' + path)
    ).first()
    if existing:
        return jsonify({'error': '文件夹已存在'}), 400
    folder = Folder(path=path, user_id=user.id)
    db.session.add(folder)
    db.session.commit()
    return jsonify({'message': '文件夹已创建', 'path': path})


@app.route('/api/delete_folder', methods=['POST'])
@api_login_required
def api_delete_folder():
    user = get_api_user()
    data = request.get_json()
    path = data.get('path', '').strip().strip('/')
    if not path:
        return jsonify({'error': '路径不能为空'}), 400

    path_variants = [path, '/' + path]
    prefix_variants = [path + '/', '/' + path + '/']

    file_conditions = db.or_(
        *[File.folder == v for v in path_variants],
        *[File.folder.startswith(p) for p in prefix_variants]
    )
    files = File.query.filter(File.user_id == user.id, file_conditions).all()
    for f in files:
        release_file_blob(f)
        db.session.delete(f)

    folder_conditions = db.or_(
        *[Folder.path == v for v in path_variants],
        *[Folder.path.startswith(p) for p in prefix_variants]
    )
    folders = Folder.query.filter(Folder.user_id == user.id, folder_conditions).all()
    for fo in folders:
        db.session.delete(fo)

    db.session.commit()
    return jsonify({'message': '文件夹已删除'})


@app.route('/api/rename_folder', methods=['POST'])
@api_login_required
def api_rename_folder():
    user = get_api_user()
    data = request.get_json()
    old_path = data.get('path', '').strip().strip('/')
    new_name = data.get('name', '').strip()
    if not old_path or not new_name:
        return jsonify({'error': '参数不完整'}), 400
    if '/' in new_name:
        return jsonify({'error': '名称不能包含 /'}), 400

    parent = old_path.rsplit('/', 1)[0] if '/' in old_path else ''
    new_path = f'{parent}/{new_name}' if parent else new_name

    if Folder.query.filter_by(user_id=user.id, path=new_path).first():
        return jsonify({'error': '同名文件夹已存在'}), 409

    old_prefix = old_path + '/'
    new_prefix = new_path + '/'

    folder = Folder.query.filter_by(user_id=user.id, path=old_path).first()
    if not folder:
        return jsonify({'error': '文件夹不存在'}), 404
    folder.path = new_path

    for fo in Folder.query.filter(Folder.user_id == user.id, Folder.path.startswith(old_prefix)).all():
        fo.path = new_prefix + fo.path[len(old_prefix):]

    for f in File.query.filter(File.user_id == user.id, File.folder == old_path).all():
        f.folder = new_path
    for f in File.query.filter(File.user_id == user.id, File.folder.startswith(old_prefix)).all():
        f.folder = new_prefix + f.folder[len(old_prefix):]

    db.session.commit()
    return jsonify({'message': '文件夹已重命名', 'new_path': new_path})


# ── Admin API ─────────────────────────────────────────────────────────────

@app.route('/admin/api/stats')
@login_required
def admin_stats():
    if not current_user.is_admin:
        abort(403)
    return jsonify({
        'user_count': User.query.count(),
        'file_count': File.query.count(),
        'total_size': db.session.query(db.func.coalesce(db.func.sum(File.size), 0)).scalar(),
        'human_size': human_size(db.session.query(db.func.coalesce(db.func.sum(File.size), 0)).scalar()),
        'admin_count': User.query.filter_by(is_admin=True).count(),
    })


@app.route('/admin/api/config')
@login_required
def admin_get_config():
    if not current_user.is_admin:
        abort(403)
    return jsonify({
        'max_file_size_mb': get_max_file_size_mb(),
    })


@app.route('/admin/api/config', methods=['POST'])
@login_required
def admin_set_config():
    if not current_user.is_admin:
        abort(403)
    data = request.get_json()
    if 'max_file_size_mb' in data:
        val = int(data['max_file_size_mb'])
        if val < 1:
            return jsonify({'error': '最小限制为 1 MB'}), 400
        if val > 10240:
            return jsonify({'error': '最大限制为 10240 MB (10 GB)'}), 400
        SystemConfig.set('max_file_size_mb', val)
    return jsonify({'message': '设置已保存', 'max_file_size_mb': get_max_file_size_mb()})


@app.route('/admin/api/users')
@login_required
def admin_users():
    if not current_user.is_admin:
        abort(403)
    search = request.args.get('search', '')
    q = User.query
    if search:
        q = q.filter(User.username.contains(search) | User.email.contains(search))
    users = q.order_by(User.id).all()
    return jsonify({'users': [{
        'id': u.id,
        'username': u.username,
        'email': u.email,
        'is_admin': u.is_admin,
        'is_disabled': u.is_disabled,
        'file_count': u.files.count(),
        'human_size': human_size(db.session.query(db.func.coalesce(db.func.sum(File.size), 0)).filter(File.user_id == u.id).scalar()),
        'last_login_ip': u.last_login_ip or '-',
        'last_login_at': u.last_login_at.strftime('%Y-%m-%d %H:%M') if u.last_login_at else '-',
    } for u in users]})


@app.route('/admin/api/users/<int:uid>/toggle_disable', methods=['POST'])
@login_required
def admin_toggle_disable(uid):
    if not current_user.is_admin:
        abort(403)
    u = User.query.get_or_404(uid)
    if u.id == current_user.id:
        return jsonify({'error': '不能禁用自己'}), 400
    u.is_disabled = not u.is_disabled
    db.session.commit()
    return jsonify({'is_disabled': u.is_disabled})


@app.route('/admin/api/users/<int:uid>/toggle_admin', methods=['POST'])
@login_required
def admin_toggle_admin(uid):
    if not current_user.is_admin:
        abort(403)
    u = User.query.get_or_404(uid)
    if u.id == current_user.id:
        return jsonify({'error': '不能修改自己的管理员状态'}), 400
    u.is_admin = not u.is_admin
    db.session.commit()
    return jsonify({'is_admin': u.is_admin})


@app.route('/admin/api/users/<int:uid>/reset_password', methods=['POST'])
@login_required
def admin_reset_password(uid):
    if not current_user.is_admin:
        abort(403)
    data = request.get_json()
    pw = data.get('password', '')
    if len(pw) < 6:
        return jsonify({'error': '密码至少6位'}), 400
    u = User.query.get_or_404(uid)
    u.set_password(pw)
    db.session.commit()
    return jsonify({'message': '密码已重置'})


@app.route('/admin/api/users/<int:uid>', methods=['DELETE'])
@login_required
def admin_delete_user(uid):
    if not current_user.is_admin:
        abort(403)
    u = User.query.get_or_404(uid)
    if u.id == current_user.id:
        return jsonify({'error': '不能删除自己'}), 400
    for f in u.files.all():
        release_file_blob(f)
        db.session.delete(f)
    for fo in u.folders.all():
        db.session.delete(fo)
    db.session.delete(u)
    db.session.commit()
    return jsonify({'message': '用户已删除'})


@app.route('/admin/api/users/<int:uid>/files')
@login_required
def admin_user_files(uid):
    if not current_user.is_admin:
        abort(403)
    u = User.query.get_or_404(uid)
    search = request.args.get('search', '')
    q = File.query.filter_by(user_id=uid)
    if search:
        q = q.filter(File.original_name.contains(search))
    files = q.order_by(File.uploaded_at.desc()).all()
    return jsonify({
        'user': {'id': u.id, 'username': u.username},
        'files': [{
            'id': f.id,
            'name': f.original_name,
            'size': f.size,
            'human_size': human_size(f.size),
            'category': file_category(f.mime_type, f.original_name),
            'uploaded_at': f.uploaded_at.strftime('%Y-%m-%d %H:%M') if f.uploaded_at else '',
            'url': get_file_url(f),
            'owner': u.username,
        } for f in files],
    })


@app.route('/admin/api/files/all')
@login_required
def admin_all_files():
    if not current_user.is_admin:
        abort(403)
    search = request.args.get('search', '')
    q = File.query
    if search:
        q = q.filter(File.original_name.contains(search))
    files = q.order_by(File.uploaded_at.desc()).all()
    users = {u.id: u.username for u in User.query.all()}
    return jsonify({'files': [{
        'id': f.id,
        'name': f.original_name,
        'size': f.size,
        'human_size': human_size(f.size),
        'category': file_category(f.mime_type, f.original_name),
        'uploaded_at': f.uploaded_at.strftime('%Y-%m-%d %H:%M') if f.uploaded_at else '',
        'url': get_file_url(f),
        'owner': users.get(f.user_id, '?'),
    } for f in files]})


@app.route('/admin/api/files/<int:fid>', methods=['DELETE'])
@login_required
def admin_delete_file(fid):
    if not current_user.is_admin:
        abort(403)
    f = File.query.get_or_404(fid)
    release_file_blob(f)
    db.session.delete(f)
    db.session.commit()
    return jsonify({'message': '文件已删除'})


@app.route('/admin/api/files/batch_delete', methods=['POST'])
@login_required
def admin_batch_delete():
    if not current_user.is_admin:
        abort(403)
    data = request.get_json()
    ids = data.get('ids', [])
    deleted = 0
    for fid in ids:
        f = File.query.get(fid)
        if f:
            release_file_blob(f)
            db.session.delete(f)
            deleted += 1
    db.session.commit()
    return jsonify({'message': f'已删除 {deleted} 个文件', 'deleted': deleted})


# ── IP Whitelist Admin API ────────────────────────────────────────────────

@app.route('/admin/api/allowed_ips')
@login_required
def admin_list_ips():
    if not current_user.is_admin:
        abort(403)
    ips = AllowedIP.query.order_by(AllowedIP.id).all()
    return jsonify({
        'restriction_active': len(ips) > 0,
        'ips': [{
            'id': ip.id,
            'ip': ip.ip,
            'label': ip.label or '',
            'created_at': ip.created_at.strftime('%Y-%m-%d %H:%M') if ip.created_at else '',
        } for ip in ips],
    })


@app.route('/admin/api/allowed_ips', methods=['POST'])
@login_required
def admin_add_ip():
    if not current_user.is_admin:
        abort(403)
    data = request.get_json()
    ip_addr = data.get('ip', '').strip()
    label = data.get('label', '').strip()
    if not ip_addr:
        return jsonify({'error': 'IP 不能为空'}), 400
    if AllowedIP.query.filter_by(ip=ip_addr).first():
        return jsonify({'error': '该 IP 已在白名单中'}), 400
    entry = AllowedIP(ip=ip_addr, label=label)
    db.session.add(entry)
    db.session.commit()
    return jsonify({'message': 'IP 已添加'})


@app.route('/admin/api/allowed_ips/<int:iid>', methods=['DELETE'])
@login_required
def admin_delete_ip(iid):
    if not current_user.is_admin:
        abort(403)
    entry = AllowedIP.query.get_or_404(iid)
    db.session.delete(entry)
    db.session.commit()
    return jsonify({'message': 'IP 已删除'})


@app.route('/admin/api/allowed_ips/clear', methods=['POST'])
@login_required
def admin_clear_ips():
    if not current_user.is_admin:
        abort(403)
    AllowedIP.query.delete()
    db.session.commit()
    return jsonify({'message': '白名单已清空'})


@app.route('/admin/api/current_ip')
@login_required
def admin_current_ip():
    return jsonify({'ip': get_client_ip()})


# ── Share Links ───────────────────────────────────────────────────────────

def _gen_share_code(length=8):
    chars = string.ascii_lowercase + string.digits
    while True:
        code = ''.join(random.choices(chars, k=length))
        if not Share.query.filter_by(code=code).first():
            return code


@app.route('/api/share/create', methods=['POST'])
@api_login_required
def api_share_create():
    user = get_api_user()
    data = request.get_json()
    expire_minutes = data.get('expire_minutes', 60)
    file_id = data.get('file_id')
    folder_path = data.get('folder_path')
    passcode = ''.join(random.choices(string.digits, k=4))

    if not file_id and folder_path is None:
        return jsonify({'error': '请指定分享的文件或文件夹'}), 400
    try:
        expire_minutes = max(1, int(expire_minutes))
    except (ValueError, TypeError):
        return jsonify({'error': '无效的过期时间'}), 400

    if file_id:
        f = File.query.get(file_id)
        if not f or f.user_id != user.id:
            return jsonify({'error': '文件不存在'}), 404
        snap_name = f.original_name
        snap_folder = f.folder or ''
        folder_path = None
    else:
        folder_path = folder_path.strip('/')
        snap_name = folder_path.rsplit('/', 1)[-1] if folder_path else '/'
        snap_folder = folder_path
        file_id = None

    share = Share(
        code=_gen_share_code(),
        passcode=passcode,
        user_id=user.id,
        file_id=file_id,
        folder_path=folder_path,
        snap_name=snap_name,
        snap_folder=snap_folder,
        expires_at=_now() + timedelta(minutes=expire_minutes),
    )
    db.session.add(share)
    db.session.commit()
    return jsonify({
        'code': share.code,
        'url': f'/s/{share.code}',
        'passcode': passcode,
        'expires_at': share.expires_at.strftime('%Y-%m-%d %H:%M:%S'),
    })


@app.route('/api/share/list')
@api_login_required
def api_share_list():
    user = get_api_user()
    shares = Share.query.filter_by(user_id=user.id).order_by(Share.created_at.desc()).all()
    result = []
    for s in shares:
        if s.is_folder:
            name = f'/{s.folder_path}' if s.folder_path else '/'
            locate = s.folder_path or ''
            deleted = bool(s.folder_path and not Folder.query.filter_by(user_id=user.id, path=s.folder_path).first())
        else:
            f = File.query.get(s.file_id) if s.file_id else None
            name = f.original_name if f else (s.snap_name or '(未知文件)')
            locate = f.folder if f else (s.snap_folder or '')
            deleted = f is None
        if s.is_folder:
            full_path = f'/{locate}' if locate else '/'
        else:
            full_path = f'/{locate}/{name}'.replace('//', '/') if locate else f'/{name}'
        result.append({
            'id': s.id,
            'code': s.code,
            'passcode': s.passcode,
            'is_folder': s.is_folder,
            'name': name,
            'locate_folder': locate,
            'full_path': full_path,
            'deleted': deleted,
            'expires_at': s.expires_at.strftime('%Y-%m-%d %H:%M:%S'),
            'is_expired': s.is_expired,
            'created_at': s.created_at.strftime('%Y-%m-%d %H:%M'),
            'url': f'/s/{s.code}',
        })
    return jsonify({'shares': result})


@app.route('/api/share/<int:sid>/renew', methods=['POST'])
@api_login_required
def api_share_renew(sid):
    user = get_api_user()
    s = Share.query.get_or_404(sid)
    if s.user_id != user.id and not user.is_admin:
        abort(403)
    data = request.get_json()
    try:
        expire_minutes = max(0, int(data.get('expire_minutes', 60)))
    except (ValueError, TypeError):
        return jsonify({'error': '无效的过期时间'}), 400
    if expire_minutes == 0:
        s.expires_at = _now() - timedelta(seconds=1)
        msg = '分享已暂停'
    else:
        s.expires_at = _now() + timedelta(minutes=expire_minutes)
        msg = '有效期已更新'
    db.session.commit()
    return jsonify({
        'message': msg,
        'expires_at': s.expires_at.strftime('%Y-%m-%d %H:%M:%S'),
        'paused': expire_minutes == 0,
    })


@app.route('/api/share/<int:sid>', methods=['DELETE'])
@api_login_required
def api_share_delete(sid):
    user = get_api_user()
    s = Share.query.get_or_404(sid)
    if s.user_id != user.id and not user.is_admin:
        abort(403)
    db.session.delete(s)
    db.session.commit()
    return jsonify({'message': '分享已取消'})


@app.route('/s/<code>')
def share_page(code):
    s = Share.query.filter_by(code=code).first_or_404()
    if s.is_expired:
        return render_template('share.html', expired=True, share=None)
    return render_template('share.html', expired=False, share={'code': s.code, 'is_folder': s.is_folder})


@app.route('/api/share/<code>/verify', methods=['POST'])
def api_share_verify(code):
    s = Share.query.filter_by(code=code).first()
    if not s:
        return jsonify({'error': '分享链接不存在'}), 404
    if s.is_expired:
        return jsonify({'error': '分享链接已过期'}), 410
    data = request.get_json()
    if data.get('passcode') != s.passcode:
        return jsonify({'error': '口令错误'}), 403
    ser = URLSafeTimedSerializer(app.config['SECRET_KEY'])
    token = ser.dumps({'share_id': s.id}, salt='share-access')
    result = {'token': token, 'is_folder': s.is_folder}
    if s.is_folder:
        result['folder_path'] = s.folder_path or ''
        result['name'] = f'/{s.folder_path}' if s.folder_path else '/'
    else:
        result['file'] = {
            'id': s.file.id,
            'name': s.file.original_name,
            'size': human_size(s.file.size),
            'category': file_category(s.file.mime_type, s.file.original_name),
        }
    return jsonify(result)


def _verify_share_token(code, token):
    s = Share.query.filter_by(code=code).first()
    if not s or s.is_expired:
        return None, None
    ser = URLSafeTimedSerializer(app.config['SECRET_KEY'])
    try:
        data = ser.loads(token, salt='share-access', max_age=24*3600)
        if data.get('share_id') != s.id:
            return None, None
        return s, data
    except (BadSignature, SignatureExpired):
        return None, None


@app.route('/api/share/<code>/files')
def api_share_files(code):
    token = request.args.get('token', '')
    s, _ = _verify_share_token(code, token)
    if not s:
        return jsonify({'error': '无效的访问凭证'}), 403
    if not s.is_folder:
        return jsonify({'error': '此分享不是文件夹'}), 400

    sub = request.args.get('sub', '').strip('/')
    base = s.folder_path or ''
    browse_path = f'{base}/{sub}'.strip('/') if sub else base

    folders = Folder.query.filter(
        Folder.user_id == s.user_id,
        Folder.path.like(f'{browse_path}/%') if browse_path else Folder.path.notlike('')
    ).all()
    direct_folders = set()
    prefix = f'{browse_path}/' if browse_path else ''
    for fo in folders:
        rest = fo.path[len(prefix):] if fo.path.startswith(prefix) else ''
        if rest and '/' not in rest:
            direct_folders.add(rest)

    files = File.query.filter_by(user_id=s.user_id, folder=browse_path).all()
    return jsonify({
        'current_folder': browse_path,
        'base_folder': base,
        'folders': sorted([{'name': n} for n in direct_folders], key=lambda x: x['name']),
        'files': [{
            'id': f.id,
            'name': f.original_name,
            'size': f.size,
            'human_size': human_size(f.size),
            'category': file_category(f.mime_type, f.original_name),
            'uploaded_at': f.uploaded_at.strftime('%Y-%m-%d %H:%M'),
        } for f in files],
    })


@app.route('/api/share/<code>/download/<int:fid>')
def api_share_download(code, fid):
    token = request.args.get('token', '')
    s, _ = _verify_share_token(code, token)
    if not s:
        return jsonify({'error': '无效的访问凭证'}), 403

    f = File.query.get_or_404(fid)
    if f.user_id != s.user_id:
        abort(403)

    if s.file_id:
        if f.id != s.file_id:
            abort(403)
    else:
        base = s.folder_path or ''
        if base and not f.folder.startswith(base):
            abort(403)
        if not base and f.folder == '':
            pass
        elif not base:
            pass

    path = get_file_path(f)
    if not os.path.exists(path):
        return jsonify({'error': '文件不存在'}), 404
    if request.args.get('inline'):
        return send_file(path, as_attachment=False, download_name=f.original_name, mimetype=f.mime_type)
    return send_file(path, as_attachment=True, download_name=f.original_name)


@app.route('/api/share/<code>/preview/<int:fid>')
def api_share_preview(code, fid):
    token = request.args.get('token', '')
    s, _ = _verify_share_token(code, token)
    if not s:
        return jsonify({'error': '无效的访问凭证'}), 403
    f = File.query.get_or_404(fid)
    if f.user_id != s.user_id:
        abort(403)
    if s.file_id and f.id != s.file_id:
        abort(403)
    if not s.file_id:
        base = s.folder_path or ''
        if base and not f.folder.startswith(base):
            abort(403)
    cat = file_category(f.mime_type, f.original_name)
    if cat != 'text':
        return jsonify({'error': '不支持预览'}), 400
    path = get_file_path(f)
    if not os.path.exists(path):
        return jsonify({'error': '文件不存在'}), 404
    if f.size > 2 * 1024 * 1024:
        return jsonify({'content': '（文件过大，无法预览，请下载查看）', 'truncated': True})
    try:
        with open(path, 'r', encoding='utf-8', errors='replace') as fp:
            return jsonify({'content': fp.read(), 'truncated': False})
    except Exception:
        return jsonify({'error': '无法读取文件'}), 400


# ── Init ──────────────────────────────────────────────────────────────────

def _migrate_to_blob_storage():
    """One-time migration: move existing per-user files into blob storage."""
    import shutil
    inspector = db.inspect(db.engine)

    if 'file_blob' not in inspector.get_table_names():
        db.create_all()

    file_columns = [c['name'] for c in inspector.get_columns('file')]
    if 'blob_id' not in file_columns:
        db.session.execute(db.text(
            'ALTER TABLE file ADD COLUMN blob_id INTEGER REFERENCES file_blob(id)'
        ))
        db.session.commit()

    files = File.query.filter(File.blob_id.is_(None)).all()

    blob_base = os.path.join(app.config['UPLOAD_FOLDER'], '_blobs')
    migrated = 0

    for f in files:
        old_path = os.path.join(app.config['UPLOAD_FOLDER'], str(f.user_id), f.stored_name)
        if not os.path.exists(old_path):
            continue

        h = hashlib.sha256()
        with open(old_path, 'rb') as fp:
            while True:
                chunk = fp.read(65536)
                if not chunk:
                    break
                h.update(chunk)
        sha256 = h.hexdigest()

        blob = FileBlob.query.filter_by(sha256=sha256).first()
        if blob:
            blob.ref_count += 1
            f.blob_id = blob.id
            os.remove(old_path)
        else:
            ext = os.path.splitext(f.stored_name)[1].lower()
            blob_stored = sha256[:2] + '/' + sha256 + ext
            dest_dir = os.path.join(blob_base, sha256[:2])
            os.makedirs(dest_dir, exist_ok=True)
            dest_path = os.path.join(dest_dir, sha256 + ext)

            if not os.path.exists(dest_path):
                shutil.move(old_path, dest_path)
            else:
                os.remove(old_path)

            blob = FileBlob(sha256=sha256, stored_name=blob_stored,
                            size=f.size, ref_count=1)
            db.session.add(blob)
            db.session.flush()
            f.blob_id = blob.id
        migrated += 1

    if migrated:
        db.session.commit()
        print(f' * [Dedup] Migrated {migrated} file(s) to blob storage')

    uploads_dir = app.config['UPLOAD_FOLDER']
    for entry in os.scandir(uploads_dir):
        if entry.is_dir() and entry.name.isdigit():
            uid = int(entry.name)
            for fname in os.listdir(entry.path):
                if not File.query.filter_by(user_id=uid, stored_name=fname).first():
                    try:
                        os.remove(os.path.join(entry.path, fname))
                    except OSError:
                        pass
            try:
                if not os.listdir(entry.path):
                    os.rmdir(entry.path)
            except OSError:
                pass


with app.app_context():
    db.create_all()
    _migrate_to_blob_storage()
    if not User.query.filter_by(username='admin').first():
        admin_user = User(username='admin', email='admin@roccloud.local', is_admin=True)
        admin_user.set_password('admin123')
        db.session.add(admin_user)
        db.session.commit()


if __name__ == '__main__':
    host = os.environ.get('HOST', '0.0.0.0')
    port = int(os.environ.get('PORT', 5000))
    use_https = os.environ.get('HTTPS', '').lower() in ('1', 'true', 'yes')
    ssl_ctx = None
    if use_https:
        ssl_dir = os.path.join(app.root_path, 'ssl')
        cert = os.path.join(ssl_dir, 'cert.pem')
        key = os.path.join(ssl_dir, 'key.pem')
        if os.path.exists(cert) and os.path.exists(key):
            ssl_ctx = (cert, key)
        else:
            print(' * [WARN] HTTPS=true 但未找到 ssl/cert.pem 和 ssl/key.pem，回退到 HTTP')
    if ssl_ctx:
        app.run(host=host, port=port, debug=False, ssl_context=ssl_ctx)
    else:
        app.run(host=host, port=port, debug=True)
else:
        app.run(host=host, port=port, debug=True)
