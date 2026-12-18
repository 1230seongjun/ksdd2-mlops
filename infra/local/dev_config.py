"""Shared DEV nginx routing: auth/history API and separate model server."""
def nginx_config(template):
    route = '''    location ~ ^/api/(predict|models|health)(/|$) {
        rewrite ^/api/(.*)$ /$1 break;
        proxy_pass http://127.0.0.1:8001;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
'''
    return template.replace('    location /api/ {', route + '    location /api/ {')
