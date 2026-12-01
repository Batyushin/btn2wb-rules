#!/bin/bash
set -e

PKG_NAME="btn2wb-rules"
PKG_VER="$(node -p "require('./src/package.json').version")"
BUILD_DIR="build_deb"

echo "1. Установка зависимостей Node.js..."
cd src
npm install --production
cd ..

echo "2. Подготовка структуры .deb пакета..."
rm -rf "${BUILD_DIR}"
mkdir -p "${BUILD_DIR}/DEBIAN"
mkdir -p "${BUILD_DIR}/usr/lib/${PKG_NAME}"
mkdir -p "${BUILD_DIR}/etc"
mkdir -p "${BUILD_DIR}/usr/share/wb-mqtt-homeui/gates.d"
mkdir -p "${BUILD_DIR}/usr/lib/systemd/system"

cp -r src/* "${BUILD_DIR}/usr/lib/${PKG_NAME}/"
cp config/btn2wb-rules.conf "${BUILD_DIR}/etc/btn2wb-rules.conf"
cp config/btn2wb-rules.gate.json "${BUILD_DIR}/usr/share/wb-mqtt-homeui/gates.d/btn2wb-rules.json"
cp systemd/btn2wb-rules.service "${BUILD_DIR}/usr/lib/systemd/system/btn2wb-rules.service"

cat <<EOF > "${BUILD_DIR}/DEBIAN/control"
Package: ${PKG_NAME}
Version: ${PKG_VER}
Section: misc
Priority: optional
Architecture: all
Depends: nodejs, mosquitto, curl, tar, wb-rules, wb-mqtt-homeui (>= 2.241.0), wb-mqtt-serial
Maintainer: Dmitry Batyushin (@red_ik) <batyushin@batyushin.ru>
Description: Wiren Board automation UI for rules, modules and integrations
 Generates native /etc/wb-rules/*.js files and provides module configuration,
 input diagnostics, a Sprut.hub integration settings page and scheduled backups.
EOF

cat <<EOF > "${BUILD_DIR}/DEBIAN/conffiles"
/etc/btn2wb-rules.conf
EOF

cat <<'EOF' > "${BUILD_DIR}/DEBIAN/preinst"
#!/bin/sh
set -e
legacy_config_path=/etc/btn2wb-rules.conf.dpkg-old
migration_config_path=/var/lib/btn2wb-rules/legacy-ui-config.json
if [ -f "$legacy_config_path" ] && [ ! -f "$migration_config_path" ]; then
  mkdir -p /var/lib/btn2wb-rules
  cp -p "$legacy_config_path" "$migration_config_path"
fi
native_config_path=/var/lib/btn2wb-rules/native-logic-ui.json
if [ -f /etc/btn2wb-native-logic.conf ] && [ ! -f "$native_config_path" ]; then
  mkdir -p /var/lib/btn2wb-rules
  cp -p /etc/btn2wb-native-logic.conf "$native_config_path"
  chmod 600 "$native_config_path"
fi
exit 0
EOF
chmod 755 "${BUILD_DIR}/DEBIAN/preinst"

cat <<'EOF' > "${BUILD_DIR}/DEBIAN/postinst"
#!/bin/sh
set -e
legacy_config_path=/var/lib/btn2wb-rules/legacy-ui-config.json
if [ -f "$legacy_config_path" ] && node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(c.dali3 && c.motion && c.custom && c.preview ? 0 : 1);' "$legacy_config_path"; then
  mkdir -p /var/backups/btn2wb-rules
  cp -p "$legacy_config_path" /var/backups/btn2wb-rules/btn2wb-rules.conf.pre-2.1.1
  cp -p "$legacy_config_path" /etc/btn2wb-rules.conf
  rm -f "$legacy_config_path"
fi
rm -f /usr/share/wb-mqtt-confed/schemas/btn2wb-rules.schema.json
mkdir -p /var/lib/btn2wb-rules
if [ -f /etc/btn2wb-native-logic.conf ] && [ ! -f /var/lib/btn2wb-rules/native-logic-ui.json ]; then
  cp -p /etc/btn2wb-native-logic.conf /var/lib/btn2wb-rules/native-logic-ui.json
  chmod 600 /var/lib/btn2wb-rules/native-logic-ui.json
fi
rm -f /etc/btn2wb-native-logic.conf
rm -f /usr/share/wb-mqtt-confed/schemas/btn2wb-native-logic.schema.json
systemctl daemon-reload
systemctl enable btn2wb-rules.service
systemctl restart btn2wb-rules.service
systemctl restart wb-mqtt-confed.service || true
wb-homeui-gates apply >/dev/null 2>&1 || true
exit 0
EOF
chmod 755 "${BUILD_DIR}/DEBIAN/postinst"

cat <<'EOF' > "${BUILD_DIR}/DEBIAN/prerm"
#!/bin/sh
set -e
if [ "$1" = "remove" ] || [ "$1" = "purge" ]; then
  systemctl stop btn2wb-rules.service || true
  systemctl disable btn2wb-rules.service || true
fi
exit 0
EOF
chmod 755 "${BUILD_DIR}/DEBIAN/prerm"

cat <<'EOF' > "${BUILD_DIR}/DEBIAN/postrm"
#!/bin/sh
set -e
systemctl daemon-reload
systemctl restart wb-mqtt-confed.service || true
wb-homeui-gates apply >/dev/null 2>&1 || true
if [ "$1" = "purge" ]; then
  rm -f /etc/btn2wb-rules.conf
  rm -f /etc/btn2wb-native-logic.conf
  rm -f /var/lib/btn2wb-rules/native-logic-ui.json
  rm -f /var/lib/btn2wb-rules/native-logic-pending.json
  rm -f /var/lib/btn2wb-rules/telegram-backups.json
  rm -f /usr/share/wb-mqtt-confed/schemas/btn2wb-rules.schema.json
  rm -f /usr/share/wb-mqtt-confed/schemas/btn2wb-native-logic.schema.json
fi
exit 0
EOF
chmod 755 "${BUILD_DIR}/DEBIAN/postrm"

chown -R root:root "${BUILD_DIR}" 2>/dev/null || true
dpkg-deb --root-owner-group --build "${BUILD_DIR}" "${PKG_NAME}_${PKG_VER}_all.deb"
rm -rf "${BUILD_DIR}"
echo "Готово! Собран пакет: ${PKG_NAME}_${PKG_VER}_all.deb"
