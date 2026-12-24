# Recalcula el hash del <script type="module"> de index.html y actualiza la CSP (T4.3). Uso: python3 tasks/csp-hash.py
import re, hashlib, base64, sys
import os; p=os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'index.html'); s=open(p,encoding='utf8').read()
m=re.search(r'\n<script type="module">(.*?)</script>', s, re.S)
h=base64.b64encode(hashlib.sha256(m.group(1).encode('utf8')).digest()).decode()
csp=("default-src 'self'; script-src 'self' 'sha256-%s' https://www.gstatic.com https://apis.google.com; "
     "connect-src 'self' https://*.googleapis.com https://apis.google.com https://api.argentinadatos.com https://api.open-meteo.com https://*.workers.dev; frame-src https://garage-radar-4ac64.firebaseapp.com https://accounts.google.com https://apis.google.com; "
     "img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'none'") % h
tag='<meta http-equiv="Content-Security-Policy" content="%s">' % csp
if 'http-equiv="Content-Security-Policy"' in s:
    s=re.sub(r'<meta http-equiv="Content-Security-Policy" content="[^"]*">', tag, s)
else:
    s=s.replace('<meta charset="utf-8">\n', '<meta charset="utf-8">\n<!-- T4.3: CSP. El hash es del <script type="module"> de abajo: si cambia el script, correr `python3 tasks/csp-hash.py` (el smoke avisa). Para volver atrás, borrar esta línea. -->\n'+tag+'\n',1)
open(p,'w',encoding='utf8').write(s); print(h)
