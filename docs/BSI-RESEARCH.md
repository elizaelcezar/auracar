# BSI / CAN avançado · pesquisa e limites

## Objetivo
Avaliar se é possível ler dados do BSI (portas, luzes, limpadores, bateria, serviço) no Peugeot 208 2015 e integrar ao AURACAR sem comprometer segurança, imobilizador ou garantia.

## Por que o OBD2 genérico não resolve
- O conector OBD2 expõe normalmente o **CAN do motor** (pinos 6/14) e serviços de emissões.
- O BSI fica atrás do gateway, em outra rede (comfort CAN) e usa **UDS/KWP proprietário** da PSA.
- Portas, luzes e limpadores não são PIDs OBD2; exigem DID/UDS ou escuta de frames de broadcast.
- ELM327 clone não é confiável para UDS multi-frame/ISO-TP; pode travar ou responder de forma incompleta.

## Dois caminhos

### 1. Escuta passiva (mais seguro)
- Ler apenas os frames que o BSI já transmite no comfort CAN.
- Não envia nada; risco baixo de brick.
- Precisa de acesso físico à rede comfort (não necessariamente no OBD2) e de um DBC/decodificação validada.
- Entrega possível: portas, luzes, status de bateria, alguns dados de serviço.

### 2. Diagnóstico UDS ativo (mais poderoso, mais risco)
- Sessão estendida (`10`), leitura por DID (`22`), às vezes controle de I/O (`2F`) e segurança (`27`).
- Exige CAN ID correto, ISO-TP, temporização e, em alguns casos, seed/key proprietário.
- **Não implementar bypass de segurança/imobilizador.** Sem autorização e documentação, o caminho é inviável.
- Qualquer escrita (travar/destravar, acionar atuador) pode imobilizar o carro ou queimar módulos.

## Hardware mínimo para pesquisa
- Interface CAN confiável (CANable 2.0, OBDLink, Macchina M2 ou similar), não ELM327 clone.
- Banco de testes: BSI + chicote + fonte 12 V + terminação 120 Ω.
- Analisador lógico/CAN para validar bitrate e frames.
- Multímetro e fonte com limite de corrente.

## Integração proposta no AURACAR
1. Serviço/bridge nativo opcional `AuraCarCan` (USB/BT) entregando frames/DIDs em JSON.
2. Decodificador no WebView, somente leitura, com opt-in explícito.
3. Modo “Avançado PSA” separado do OBD2; nunca misturar com alertas de segurança sem validação.
4. Sem escritas, sem seed/key, sem imobilizador na primeira fase.
5. Falha segura: se o barramento não responder, volta ao OBD2 normal.

## O que o REA pode ajudar
- Engenharia reversa do DiagBox/app PSA/firmware para descobrir CAN IDs, DIDs e formato dos frames.
- Não fornece pilha CAN, hardware nem autorização; é um toolkit de análise.
- Uso somente em veículo próprio e dentro da lei/contrato; não contornar proteções.

## Fases
- **F0 · pesquisa:** diagrama elétrico, pinagem, bitrate, captura passiva no banco.
- **F1 · leitura passiva:** DBC + decoder read-only; validar portas/luzes.
- **F2 · UDS leitura:** DIDs seguros, sem segurança/escrita; validar em banco.
- **F3 · decisão:** só considerar escrita/atuadores com documentação, seguro e aceite explícito de risco.

## Riscos
- Brick de BSI, imobilizador, airbag, garantia, bateria descarregada.
- Frames errados podem acionar atuadores.
- Legal: direito de reparo varia; não contornar proteções de forma ilícita.

## Status
Pesquisa apenas. Nenhum acesso ativo ao BSI foi implementado no AURACAR.
