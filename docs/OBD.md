# OBD2 · leitura, diagnóstico e saúde

## Leitura
- Descoberta de PIDs suportados: `0100`, `0120`, `0140`, `0160` (até `0x60`).
- Grupos de polling:
  - **Rápido:** RPM (`0C`) e velocidade (`0D`).
  - **Médio:** temperatura (`05`), carga (`04`), MAP (`0B`), ar (`0F`), MAF (`10`), acelerador (`11`), trims (`06/07`), lambda (`44`), consumo (`5E`), combustível (`2F`), status/MIL (`01`), malha (`03`).
  - **Lento:** tensão do módulo (`42`), óleo (`5C`), ambiente (`46`), baro (`33`), etanol (`52`), distâncias (`21/31`), partidas (`30`), runtime (`1F`), sondas (`14/15/18/19`), catalisador (`3C/3E`), pressão de combustível (`22/23/0A`), trims banco 2 (`08/09`), pedal (`49/4A`).
- PIDs que deixam de responder 5 vezes são removidos da lista ativa.
- Tensão: usa `42` quando suportado; senão `ATRV`.
- Timeout de leitura de 3,5 s por PID (tolerante a clones ELM327 lentos); `0100` inicial tem timeout maior com uma nova tentativa.

## Diagnóstico
- **Confirmados:** modo `03`.
- **Pendentes:** modo `07` (prefixo `47`).
- **Permanentes:** modo `0A` (prefixo `4A`).
- **Readiness:** modo `01` PID `01` — monitores suportados e incompletos.
- **Freeze frame:** modo `02` — DTC que disparou a falha + RPM, velocidade, temperatura, carga, trims, combustível e consumo. Lido sob demanda e ao aparecer falha com o carro parado.
- Biblioteca de códigos com descrição, gravidade e orientação para os códigos mais comuns.

## Saúde e proatividade
- Nota de 0 a 100 e veredito: **Pode viajar**, **Viaje com atenção**, **Revisar antes de viajar**, **Não viaje**.
- Considera falhas críticas/avisos, DTC permanente, MIL, temperatura, bateria, combustível, LTFT, óleo e monitores de vistoria.
- Alertas ao vivo: temperatura, bateria, combustível, óleo, RPM, velocidade, LTFT, motor frio, DTC e autonomia vs destino.
- Autonomia estimada usa consumo médio das últimas viagens (L/100) e distância até o destino salvo na rota.

## Solução de problemas de conexão
- Ligue a ignição (o motor pode ficar em marcha lenta) e confirme que o adaptador ELM327 está bem encaixado na porta OBD2.
- No APK, o adaptador precisa ser **Bluetooth Classic (SPP)** e estar pareado em **Configurações > Bluetooth do Android** (PIN comum: `1234` ou `0000`). BLE puro não é suportado no APK; na web use BLE ou USB/Serial.
- Conceda a permissão **Dispositivos próximos** ao AURACAR (Android 12+); ela pode ser solicitada pelo próprio seletor de aparelhos.
- Escolha o aparelho certo (não confunda com o som do carro). Para trocar depois, use **Escolher aparelho** em Configurações > Conexão OBD2.
- Se a conexão falhar, confira se o adaptador está ligado e tente conectar novamente escolhendo outro aparelho pareado.

## Limites
- OBD2 genérico não acessa ABS, airbag, portas, cintos ou BSI.
- Mode 06, freeze frame e alguns PIDs podem não existir no veículo/adaptador.
- ELM327 clones têm limite de requisições por segundo; o polling respeita prioridades, mas leituras de freeze frame podem atrasar sensores momentaneamente.
- Leituras são informativas; não substituem diagnóstico profissional.
