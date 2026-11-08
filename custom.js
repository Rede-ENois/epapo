// This file allows implementing custom javascript. window.APP is available at this point.
// A couple of blank linkes follow to avoid merge conflicts.

/**
 * Captura do momento para a denúncia de chamada do Énóis.
 *
 * O painel da chamada é uma iframe deste app, e o Énóis não consegue ler nada de dentro dela
 * (sem `allow-same-origin`, de propósito). Quando alguém denuncia, o painel pede — uma vez, por
 * postMessage — uma fotografia do que está na tela AGORA: a câmera de quem denuncia e as telas
 * das outras pessoas. A imagem volta como data URL JPEG e é enviada por quem denunciou.
 *
 * Não é gravação: nada é capturado antes do pedido, nada fica guardado aqui, e cada pedido
 * responde uma única vez. A origem de quem pediu é conferida contra a registrada em
 * `window.EPAPO_CAPTURE_ORIGIN` (colocada pela página que embute este app); sem ela, nenhum
 * pedido é atendido.
 */
(function captureForReport() {
    const REQUEST = 'enois:call-capture-request';
    const RESPONSE = 'enois:call-capture-response';
    const FAILURE = 'enois:call-capture-failed';
    const MAX_SIDE = 1280;
    const QUALITY = 0.85;

    /** Origem tolerada: só o app que registrou a iframe recebe a imagem. */
    const allowedOrigin = () => {
        const origin = window.EPAPO_CAPTURE_ORIGIN;

        return typeof origin === 'string' && origin && origin !== 'null' ? origin : null;
    };

    const canvasOf = size => {
        const canvas = document.createElement('canvas');

        canvas.width = size.width;
        canvas.height = size.height;

        return canvas;
    };

    /** Desenha o primeiro vídeo legível de um elemento do contêiner. */
    const drawVideo = (canvas, video) => {
        if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
            return false;
        }

        try {
            canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);

            return true;
        } catch (error) {
            // Vídeo de outra origem não pode ser lido; segue para o próximo.
            return false;
        }
    };

    /** Os vídeos com quadro e visíveis na página: minha câmera, transmissões de tela e outros. */
    const visibleVideos = () => Array.from(document.querySelectorAll('video'))
        .filter(video => video.videoWidth > 0 && video.videoHeight > 0
            && video.getClientRects().length > 0);

    /**
     * Monta uma folha única com as telas visíveis, lado a lado, e devolve a data URL JPEG. Devolve
     * null quando não há nada legível — o Énóis então manda a denúncia só com o relato.
     */
    const capture = () => {
        const tiles = visibleVideos();

        if (tiles.length === 0) {
            return null;
        }

        const cellWidth = Math.min(MAX_SIDE / 2, 640);
        const cells = [];
        let height = 0;

        for (const video of tiles.slice(0, 4)) {
            const ratio = video.videoHeight / video.videoWidth;
            const cellHeight = Math.max(1, Math.round(cellWidth * ratio));
            const cell = canvasOf({
                width: cellWidth,
                height: cellHeight
            });

            if (drawVideo(cell, video)) {
                cells.push(cell);
                height = Math.max(height, cellHeight);
            }
        }

        if (cells.length === 0) {
            return null;
        }

        const columns = Math.min(2, cells.length);
        const rows = Math.ceil(cells.length / columns);
        const sheet = canvasOf({
            width: columns * cellWidth,
            height: rows * height
        });
        const context = sheet.getContext('2d');

        cells.forEach((cell, index) => {
            context.drawImage(cell, (index % columns) * cellWidth, Math.floor(index / columns) * height);
        });

        return sheet.toDataURL('image/jpeg', QUALITY);
    };

    const reply = (type, requestId, payload) => {
        const origin = allowedOrigin();

        if (!origin) {
            return;
        }

        window.parent.postMessage({
            type,
            requestId,
            ...payload
        }, origin);
    };

    window.addEventListener('message', event => {
        const origin = allowedOrigin();
        const data = event.data || {};

        if (!origin || event.origin !== origin || event.source !== window.parent || data.type !== REQUEST) {
            return;
        }

        const requestId = typeof data.requestId === 'string' ? data.requestId.slice(0, 64) : '';

        if (!requestId) {
            return;
        }

        // O desenho espera o próximo quadro para pegar a imagem que o navegador acabou de entregar.
        const settle = () => {
            try {
                const image = capture();

                if (image) {
                    reply(RESPONSE, requestId, { image });
                } else {
                    reply(FAILURE, requestId, { reason: 'NOTHING_VISIBLE' });
                }
            } catch (error) {
                reply(FAILURE, requestId, { reason: 'CAPTURE_FAILED' });
            }
        };

        if (typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(settle);
        } else {
            window.setTimeout(settle, 0);
        }
    }, false);
})();

/**
 * Aviso de saída para quem embutiu este app.
 *
 * Quem decide entrar e sair da chamada é o painel do Énóis. Quando a pessoa desliga por dentro
 * do Epapo (o botão de encerrar dele), só esta página sabe: este aviso é o que faz o painel
 * fechar em vez de continuar achando que ela está na sala. Não leva dado nenhum — nem nome, nem
 * sala, nem token.
 *
 * O gatilho é o estado da conferência e não um clique: o botão do Epapo, o "sair" da própria
 * sala e a queda da conexão passam todos pelo mesmo lugar do redux. Só conta a conferência que
 * existia, para um estado vazio encontrado já na partida (a tela de espera deste app) não virar
 * um aviso de saída.
 */
(function notifyRoomExit() {
    const EXIT = 'enois:call-room-exit';
    const RETRY_MS = 250;

    const allowedOrigin = () => {
        const origin = window.EPAPO_CAPTURE_ORIGIN;

        return typeof origin === 'string' && origin && origin !== 'null' ? origin : null;
    };

    const conferenceOf = store => {
        try {
            const state = store.getState();

            return state && state['features/base/conference']?.conference;
        } catch (error) {
            return undefined;
        }
    };

    const notifyExit = () => {
        const origin = allowedOrigin();

        if (origin) {
            window.parent.postMessage({ type: EXIT }, origin);
        }
    };

    const watch = store => {
        let previous = conferenceOf(store);

        store.subscribe(() => {
            const current = conferenceOf(store);

            // Avisa uma vez, na transição "estava numa conferência" -> "não está mais". O
            // `previous` vira undefined aqui: um estado vazio repetido não gera outro aviso.
            if (previous && !current) {
                notifyExit();
            }

            previous = current;
        });
    };

    // O store nasce no componente React do app, depois deste arquivo ser avaliado. Tenta por
    // um minuto e desiste: sem store não há conferência para observar, e insistir para sempre
    // deixaria um temporizador rodando numa página que nunca vai abrir chamada.
    const start = (attempt = 0) => {
        const store = window.APP && window.APP.store;

        if (store && typeof store.subscribe === 'function') {
            watch(store);
        } else if (attempt * RETRY_MS < 60_000) {
            window.setTimeout(() => start(attempt + 1), RETRY_MS);
        }
    };

    start();
})();
