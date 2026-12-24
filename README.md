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

#### Solução de problemas de conexão
- Ligue a ignição e confira se o ELM327 está bem encaixado na porta OBD2.
- No APK, pareie o adaptador em **Configurações > Bluetooth do Android** (PIN `1234` ou `0000` costuma ser o padrão) e conceda a permissão **Dispositivos próximos** (Android 12+).
- Escolha o ELM327 na lista (evite selecionar o som do carro por engano). Erros de conexão ou timeouts mostram orientação e, se necessário, o seletor reabre.
- Para trocar o aparelho salvo, use **Escolher aparelho** em Configurações > Conexão OBD2.

### Google Sign-In
- Projeto Google Cloud: `auracar-517016`
- Client ID web: `894008723622-bv61urgj7ms7936bu5msq96lu1nig615.apps.googleusercontent.com`
- Pacote Android: `app.auracar`
- SHA-1 da assinatura: `01:10:D6:57:D8:E2:76:41:11:D2:D8:5D:E1:BB:68:D8:9C:3A:54:83`
- Para o login funcionar, crie um **OAuth client do tipo Android** (não Web, não "installed") no Google Cloud com esse pacote e SHA-1.
- Passo a passo: https://console.cloud.google.com/apis/credentials?project=auracar-517016 → Criar credenciais → ID do cliente OAuth → **Android** → pacote `app.auracar` + SHA-1 acima. Não é preciso baixar JSON.
- O Client ID **web** acima é usado como `serverClientId`; o cliente Android apenas autoriza o pacote/assinatura.
- O `client_secret` **não** deve ser commitado nem compartilhado.

## Navegação Aura 360

A tela de navegação ativa (`#nav3d`) tem o botão **360**, que abre a visão imersiva Aura 360:

- **Street View real** quando o backend `car-image` tem `GOOGLE_MAPS_API_KEY` (a chave fica só no servidor, com cache em disco por `pano_id`/heading).
- **Cenas fotorrealistas por GPS** (fallback generativo via Pollinations, cacheadas por célula de ~100 m).
- **Cenas locais embutidas** (`web/n360-day.jpg`, `n360-dusk.jpg`, `n360-night.jpg`) para abertura instantânea e uso offline.
- Sobre a cena: carro atual do usuário, rota em SVG estilo Reality View, próxima manobra, bússola, velocidade, arraste/pinça para olhar em volta e botões Mapa/Google Maps/Encerrar.

Endpoints e variáveis de ambiente do backend estão em `car-image/README.md` (`GET /api/pano`, `GET /api/pano/image`, `GOOGLE_MAPS_API_KEY`, `PANO_GENERATIVE`, `PANO_MOCK`).

## Atualizações
- O APK carrega a versão web publicada; ajustes visuais não exigem novo APK.
- No Android, o ícone de recarregar no cabeçalho busca a versão mais recente e preserva os dados locais.
- Um novo APK só é necessário quando há mudança nativa (Java/manifest/ponte).
- Em cada deploy web, incrementar `WEB_BUILD` no `index.html` e `web` no `version.json`; o app aberto mostra o modal de atualização.

## OBD2
- PIDs suportados são lidos do carro (`0100/0120/0140/0160`), VIN por `0902`.
- Leitura adaptativa: RPM/velocidade em alta frequência; temperatura, trims e sensores em rodízio; PIDs lentos espaçados.
- Diagnóstico: DTCs confirmados (`03`), pendentes (`07`) e permanentes (`0A`), readiness de vistoria (`0101`) e freeze frame (`02`).
- Saúde do veículo com nota, veredito (“pode viajar?”) e explicação/causa provável dos códigos.
- Avisos proativos: mistura pobre/rica por LTFT, motor frio com giro alto, combustível insuficiente para o destino e falhas críticas.
- Viagens gravadas automaticamente ao iniciar navegação (distância, tempo, combustível, L/100).
- Detalhes em [docs/OBD.md](docs/OBD.md).

## Aviso
Projeto pessoal, sem vínculo com Peugeot/Stellantis. Use com responsabilidade; não opere a tela enquanto dirige.

## Limitações e roadmap
- Carro 3D, luzes, setas, limpador e lâmpada queimada não vêm do OBD2 padrão; plano em [docs/ROADMAP-3D.md](docs/ROADMAP-3D.md).
- Acesso ao BSI/CAN avançado: estudo e limites em [docs/BSI-RESEARCH.md](docs/BSI-RESEARCH.md).
