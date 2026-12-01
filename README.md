# Vaapty — sistema de intermediação de veículos

Servidor Node.js (sem dependências externas) com banco SQLite, login por e-mail e senha, arquivos guardados no servidor e atualização em tempo real (a TV comemora cada venda na hora).

## Como roda

- `server.js`: API, login, banco (`/data/vapt.db`) e arquivos enviados (`/data/files`).
- `public/index.html`: a aplicação.
- `docker-compose.yml`: o app + Caddy na frente (porta 80; HTTPS automático quando houver domínio).

## Primeiro acesso

1. Abra o endereço do servidor.
2. A tela "Configurar o sistema" cria a conta do administrador. Faça isso logo depois de subir, antes de divulgar o endereço.
3. Em Configurações → Funcionários, cadastre a equipe com uma senha inicial.

## Domínio e HTTPS

Aponte o domínio (registro A) para o IP do VPS e defina `SITE_ADDRESS=seudominio.com.br` nas variáveis do projeto Docker. O Caddy emite o certificado sozinho.

## Backup

Tudo o que importa fica no volume `vapt-data` (banco e arquivos). O backup semanal do VPS na Hostinger cobre esse volume.

## Rodar localmente

```
DATA_DIR=./data node server.js
```
Depois abra http://localhost:3000.
