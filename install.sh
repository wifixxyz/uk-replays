#!/usr/bin/env bash
# ═══ Установка хранилища повторов на Linux VPS ═══
# Запускать от root:  sudo bash install.sh
set -euo pipefail

APP=/opt/uk-replays
DATA=/var/lib/uk-replays
ENVF=/etc/uk-replays.env

[[ $EUID -eq 0 ]] || { echo "Запускай через sudo"; exit 1; }

echo "═══ Хранилище повторов — установка ═══"
echo

read -rp "Домен DuckDNS (например myrp.duckdns.org), пусто — без HTTPS: " DOMAIN
DUCK_TOKEN=""
if [[ -n "$DOMAIN" ]]; then
  read -rp "Токен DuckDNS (со страницы duckdns.org, для автообновления IP): " DUCK_TOKEN
fi
read -rp "Сколько ГБ отдать под повторы [20]: " MAXGB; MAXGB=${MAXGB:-20}

# ——— Node ———
if ! command -v node >/dev/null; then
  echo "→ ставлю Node.js"
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi
echo "→ Node $(node -v)"

# ——— пользователь и файлы ———
id uk-replays &>/dev/null || useradd --system --home "$DATA" --shell /usr/sbin/nologin uk-replays
mkdir -p "$APP" "$DATA"
cp server.js "$APP/"
chown -R uk-replays:uk-replays "$DATA" "$APP"

# ——— пароль и токен ———
if [[ -f "$ENVF" ]]; then
  echo "→ $ENVF уже есть, пароль и токен не трогаю"
  source "$ENVF"
else
  PASSWORD=$(openssl rand -base64 32 | tr -dc 'A-Za-z0-9' | cut -c1-14)
  TOKEN=$(openssl rand -hex 20)
  SECRET=$(openssl rand -hex 32)
  cat > "$ENVF" <<EOF
PASSWORD=$PASSWORD
TOKEN=$TOKEN
SECRET=$SECRET
DATA_DIR=$DATA
PORT=8080
HOST=127.0.0.1
MAX_GB=$MAXGB
EOF
  chmod 600 "$ENVF"
fi

# ——— служба ———
cat > /etc/systemd/system/uk-replays.service <<EOF
[Unit]
Description=UK SA — хранилище повторов
After=network.target

[Service]
Type=simple
User=uk-replays
EnvironmentFile=$ENVF
ExecStart=/usr/bin/node $APP/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=$DATA

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now uk-replays
sleep 1
systemctl is-active --quiet uk-replays && echo "→ служба запущена" || { echo "СЛУЖБА НЕ ПОДНЯЛАСЬ:"; journalctl -u uk-replays -n 20 --no-pager; exit 1; }

# ——— HTTPS через Caddy ———
if [[ -n "$DOMAIN" ]]; then
  if ! command -v caddy >/dev/null; then
    echo "→ ставлю Caddy"
    apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update && apt-get install -y caddy
  fi
  cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
	encode gzip
	reverse_proxy 127.0.0.1:8080 {
		# повторы бывают большими — даём время на загрузку
		transport http {
			read_timeout 600s
			write_timeout 600s
		}
	}
	request_body {
		max_size 2GB
	}
}
EOF
  systemctl reload caddy || systemctl restart caddy
  echo "→ Caddy настроен, сертификат выпустится сам за пару секунд"

  # ——— обновление IP в DuckDNS ———
  if [[ -n "$DUCK_TOKEN" ]]; then
    SUB=${DOMAIN%%.duckdns.org}
    cat > /usr/local/bin/duckdns-update <<EOF
#!/bin/sh
curl -fsS "https://www.duckdns.org/update?domains=$SUB&token=$DUCK_TOKEN&ip=" >/dev/null
EOF
    chmod +x /usr/local/bin/duckdns-update
    cat > /etc/systemd/system/duckdns.service <<'EOF'
[Unit]
Description=Обновление IP в DuckDNS
[Service]
Type=oneshot
ExecStart=/usr/local/bin/duckdns-update
EOF
    cat > /etc/systemd/system/duckdns.timer <<'EOF'
[Unit]
Description=Обновлять IP в DuckDNS каждые 5 минут
[Timer]
OnBootSec=1min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
EOF
    systemctl daemon-reload
    systemctl enable --now duckdns.timer
    /usr/local/bin/duckdns-update && echo "→ DuckDNS обновлён"
  fi

  # ——— firewall ———
  if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
    ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
    echo "→ порты 80 и 443 открыты в ufw"
  fi
fi

source "$ENVF"
echo
echo "════════════════════════════════════════════"
echo " ГОТОВО. Впиши это в оверлей (⚙ → Сервер):"
echo
if [[ -n "$DOMAIN" ]]; then
  echo "   Адрес:  https://$DOMAIN"
else
  IP=$(curl -fsS4 ifconfig.me 2>/dev/null || echo "IP_СЕРВЕРА")
  echo "   Адрес:  http://$IP:8080   (без HTTPS — открой порт 8080 и поменяй HOST на 0.0.0.0 в $ENVF)"
fi
echo "   Токен:  $TOKEN"
echo
echo " Пароль для входа в веб-морду: $PASSWORD"
echo
echo " Логи:      journalctl -u uk-replays -f"
echo " Настройки: $ENVF   (после правки: systemctl restart uk-replays)"
echo "════════════════════════════════════════════"
