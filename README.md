# AURACAR — interface multimídia para Peugeot 208

Assistente de bordo minimalista com OBD2, navegação, mídia, diagnóstico e computador de bordo.
Feito para telas de 6–10" (celular, tablet ou central), em paisagem e retrato.

## Conteúdo
- `web/` — app web (HTML/CSS/JS) usado no APK e na versão publicada.
- `android/` — projeto Android (WebView + ponte Bluetooth Classic + voz nativa + Google Sign-In).
- `Dockerfile` — imagem nginx para publicar a versão web no Dokploy.

## Rodar a versão web
```bash
cd web
python3 -m http.server 8080
# abra http://localhost:8080
```
GPS do navegador exige HTTPS ou localhost.

## Android
```bash
cd android
ANDROID_HOME=/caminho/do/sdk gradle assembleRelease
```
O APK fica em `app/build/outputs/apk/release/`.

### Bluetooth
O APK fala com ELM327 **Bluetooth Classic (SPP)** via ponte nativa (`AuraCarBt`).
A versão web só suporta BLE ou USB/Serial.

### Google Sign-In
- Projeto Google Cloud: `auracar-517016`
- Client ID web: `894008723622-bv61urgj7ms7936bu5msq96lu1nig615.apps.googleusercontent.com`
- Pacote Android: `app.auracar`
- SHA-1 da assinatura: `01:10:D6:57:D8:E2:76:41:11:D2:D8:5D:E1:BB:68:D8:9C:3A:54:83`
- Para o login funcionar, crie um **OAuth client do tipo Android** (não Web, não "installed") no Google Cloud com esse pacote e SHA-1.
- Passo a passo: https://console.cloud.google.com/apis/credentials?project=auracar-517016 → Criar credenciais → ID do cliente OAuth → **Android** → pacote `app.auracar` + SHA-1 acima. Não é preciso baixar JSON.
- O Client ID **web** acima é usado como `serverClientId`; o cliente Android apenas autoriza o pacote/assinatura.
- O `client_secret` **não** deve ser commitado nem compartilhado.

## OBD2
- PIDs suportados são lidos do carro (`0100/0120/0140/0160`), VIN por `0902`.
- Portas/cintos/capô não fazem parte do OBD2 padrão; aparecem apenas se a central responder.
- Viagens gravadas automaticamente ao iniciar navegação (distância, tempo, combustível, L/100).
- Avisos ao vivo: temperatura, bateria, combustível e DTCs.

## Aviso
Projeto pessoal, sem vínculo com Peugeot/Stellantis. Use com responsabilidade; não opere a tela enquanto dirige.

## Limitações e roadmap
- Carro 3D, luzes, setas, limpador e lâmpada queimada não vêm do OBD2 padrão; plano em [docs/ROADMAP-3D.md](docs/ROADMAP-3D.md).
