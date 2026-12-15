const test = require('node:test');
const assert = require('node:assert/strict');
const {
    GeminiService,
    construirPromptGemini,
    normalizarDecisionGemini,
    crearSocketConSaludoInicial,
    respuestaErrorGemini,
    prepararConsultaProducto,
    filtrarProductosPorConsulta,
    extraerConsultaCorregida,
    detectarIntencion,
    detectarConsultaCashea,
    respuestaCashea,
    detectarSolicitudNoContacto,
    detectarDudaCompra,
    respuestaSaludo,
    respuestaPedirProducto,
    rastrearMensajesSalientes,
    detectarConsultaProductoRapida,
    detectarPreguntasProducto,
    respuestaPreguntaProducto,
    detectarSeleccion,
    detectarSolicitudUbicacion,
    extraerCantidadSolicitada,
    actualizarSesionResultados,
    limpiarTranscripcion,
    esSaludoCliente
} = require('./bot');

test('detects Cashea questions, opt-out requests, and sales hesitation', () => {
    assert.equal(detectarConsultaCashea('¿Puedo pagar con Cashea?'), true);
    assert.equal(detectarConsultaCashea('¿Tienen repuestos?'), false);
    assert.match(respuestaCashea(), /mínimo es \$25/);
    assert.match(respuestaCashea(), /3 cuotas/);
    assert.match(respuestaCashea(), /60% para nivel 1, 50% para nivel 2 y 40% para niveles 3 al 6/);
    assert.equal(detectarSolicitudNoContacto('No me escribas más, por favor'), true);
    assert.equal(detectarSolicitudNoContacto('Lo voy a pensar'), false);
    assert.equal(detectarDudaCompra('Lo veo después'), 'pausa');
    assert.equal(detectarDudaCompra('No gracias'), 'rechazo');
    assert.equal(detectarDudaCompra('¿Cuánto cuesta?'), null);
});

test('adds only predefined, customer-data-free human corrections to Gemini guidance', () => {
    const prompt = construirPromptGemini([
        { categoria: 'cashea' },
        { categoria: 'inventario' },
        { categoria: 'cashea' },
        { categoria: 'unknown', detalle: 'No debe incluirse' }
    ]);

    assert.match(prompt, /condiciones confirmadas de Cashea/);
    assert.match(prompt, /resultados reales del inventario/);
    assert.equal((prompt.match(/condiciones confirmadas de Cashea/g) || []).length, 1);
    assert.doesNotMatch(prompt, /No debe incluirse/);
});

test('Gemini service requests structured JSON and keeps only recent chat history', async () => {
    const requests = [];
    const fakeModel = {
        async generateContent(request) {
            requests.push(request);
            return {
                response: {
                    text: () => JSON.stringify({
                        accion: 'buscar_producto',
                        respuesta_texto: 'Voy a revisar el inventario.',
                        producto: 'empacadura',
                        vehiculo: 'Hyundai Accent'
                    })
                }
            };
        }
    };
    const service = new GeminiService(fakeModel, { maxMessages: 20 });

    const result = await service.generarRespuesta('¿Tienen esa empacadura?', 'cliente-1');
    service.guardarRespuesta('cliente-1', 'Sí tenemos una opción.');
    await service.generarRespuesta('¿Y el precio?', 'cliente-1');

    assert.equal(result.accion, 'buscar_producto');
    assert.equal(result.producto, 'empacadura');
    assert.equal(requests[0].contents.length, 1);
    assert.deepEqual(requests[1].contents.map(({ role }) => role), ['user', 'model', 'user']);
    assert.equal(service.historiales.get('cliente-1').mensajes.length, 3);
});

test('Gemini service rejects malformed responses and reports rate limits politely', async () => {
    const service = new GeminiService({
        async generateContent() {
            return { response: { text: () => 'not json' } };
        }
    });

    await assert.rejects(service.generarRespuesta('Hola', 'cliente-2'), /JSON inválida/);
    assert.match(respuestaErrorGemini({ status: 429 }), /muchas consultas/i);
});

test('normalizes Gemini decisions and rejects unsafe search payloads', () => {
    assert.deepEqual(normalizarDecisionGemini({
        accion: 'buscar_producto',
        respuesta_texto: 'texto que no debe usarse',
        producto: '  filtro   aceite ',
        vehiculo: ' Toyota   Corolla '
    }), {
        accion: 'buscar_producto',
        respuesta_texto: '',
        producto: 'filtro aceite',
        vehiculo: 'Toyota Corolla'
    });

    assert.deepEqual(normalizarDecisionGemini({
        accion: 'conversacion_general',
        respuesta_texto: '  Necesito más contexto.  ',
        producto: 'dato ajeno',
        vehiculo: 'dato ajeno'
    }), {
        accion: 'conversacion_general',
        respuesta_texto: 'Necesito más contexto.',
        producto: '',
        vehiculo: ''
    });

    assert.throws(
        () => normalizarDecisionGemini({ accion: 'inventar', respuesta_texto: 'hola' }),
        /formato inválido/
    );
});

test('Gemini service isolates clients and limits history to ten exchanges', async () => {
    const fakeModel = {
        async generateContent() {
            return {
                response: {
                    text: () => JSON.stringify({
                        accion: 'conversacion_general',
                        respuesta_texto: 'De acuerdo.',
                        producto: '',
                        vehiculo: ''
                    })
                }
            };
        }
    };
    const service = new GeminiService(fakeModel);

    for (let i = 0; i < 11; i++) {
        await service.generarRespuesta(`mensaje ${i}`, 'cliente-1');
        service.guardarRespuesta('cliente-1', `respuesta ${i}`);
    }
    await service.generarRespuesta('Hola', 'cliente-2');

    assert.equal(service.historiales.get('cliente-1').mensajes.length, 20);
    assert.equal(service.historiales.get('cliente-2').mensajes.length, 1);
    await assert.rejects(
        new GeminiService(null).generarRespuesta('Hola', 'cliente-3'),
        { code: 'GEMINI_API_KEY_MISSING' }
    );
});

test('keeps conversation memory for two hours by default', () => {
    const service = new GeminiService({});
    assert.equal(service.ttl, 2 * 60 * 60 * 1000);
});

test('greets and introduces itself on the first customer reply only', async () => {
    const sent = [];
    const saludos = new Map();
    let ahora = 1_000;
    const socket = crearSocketConSaludoInicial({
        async sendMessage(jid, content) {
            sent.push({ jid, content });
            return { key: { id: String(sent.length) } };
        }
    }, 'cliente@s.whatsapp.net', saludos, () => ahora);

    await socket.sendMessage('cliente@s.whatsapp.net', { text: 'Encontré estas opciones.' });
    await socket.sendMessage('cliente@s.whatsapp.net', { text: '¿Cuál te interesa?' });
    await socket.sendMessage('gerencia@s.whatsapp.net', { text: 'Consulta nueva.' });

    assert.match(sent[0].content.text, /¡Hola! Soy la inteligencia artificial de \*Autorepuestos Sildemar\*/);
    assert.match(sent[0].content.text, /Encontré estas opciones/);
    assert.equal(sent[1].content.text, '¿Cuál te interesa?');
    assert.equal(sent[2].content.text, 'Consulta nueva.');

    ahora += 2 * 60 * 60 * 1000 + 1;
    await socket.sendMessage('cliente@s.whatsapp.net', { text: '¿Tienen otro modelo?' });
    assert.match(sent[3].content.text, /¡Hola! Soy la inteligencia artificial/);
});

test('does not duplicate a greeting that already introduces the bot', async () => {
    let sent;
    const socket = crearSocketConSaludoInicial({
        async sendMessage(jid, content) {
            sent = content.text;
        }
    }, 'cliente@s.whatsapp.net', new Map(), () => 1);

    await socket.sendMessage('cliente@s.whatsapp.net', {
        text: respuestaSaludo('Ana')
    });

    assert.equal((sent.match(/inteligencia artificial/gi) || []).length, 1);
});

test('removes conversational wording while retaining the requested part and vehicle', () => {
    assert.deepEqual(
        prepararConsultaProducto('¿Tienen empacadura para Hyundai Accent?'),
        ['EMPACADURA', 'HYUNDAI', 'ACCENT']
    );
    assert.deepEqual(prepararConsultaProducto('¿Precio?'), []);
});

test('does not present meseta bushings or muñones as the complete meseta', () => {
    const inventory = [
        { nombre_producto: 'BUJE MESETA GRANDE AVEO', marca_carro: 'CHEVROLET', modelo_vehiculo: 'AVEO' },
        { nombre_producto: 'MUÑON MESETA AVEO MOTRO', marca_carro: 'CHEVROLET', modelo_vehiculo: 'AVEO' },
        { nombre_producto: 'MESETA COMPLETA AVEO', marca_carro: 'CHEVROLET', modelo_vehiculo: 'AVEO' }
    ];

    assert.deepEqual(
        filtrarProductosPorConsulta(inventory, 'meseta completa', 'Aveo').map(({ nombre_producto }) => nombre_producto),
        ['MESETA COMPLETA AVEO']
    );
    assert.deepEqual(
        filtrarProductosPorConsulta(inventory, 'meseta', 'Aveo').map(({ nombre_producto }) => nombre_producto),
        ['MESETA COMPLETA AVEO']
    );
    assert.deepEqual(
        filtrarProductosPorConsulta(inventory, 'buje meseta', 'Aveo').map(({ nombre_producto }) => nombre_producto),
        ['BUJE MESETA GRANDE AVEO']
    );
});

test('requires every requested part and vehicle term in inventory matches', () => {
    const inventory = [
        {
            nombre_producto: 'SENSOR MAF ACCENT',
            marca_carro: 'HYUNDAI',
            modelo_vehiculo: 'ACCENT',
            ano: '2015'
        },
        {
            nombre_producto: 'ROLINERA DELANTERA ACCENT',
            marca_carro: 'HYUNDAI',
            modelo_vehiculo: 'ACCENT',
            ano: '2015'
        },
        {
            nombre_producto: 'BASE MOTOR DELANTERA AUTOMATICO ACCENT',
            marca_carro: 'HYUNDAI',
            modelo_vehiculo: 'ACCENT',
            ano: '2015'
        },
        {
            nombre_producto: 'SENSOR ACCENT',
            marca_carro: 'HYUNDAI',
            modelo_vehiculo: 'ACCENT',
            ano: '2015'
        },
        {
            nombre_producto: 'ROLINERA DELANTERA AVEO',
            marca_carro: 'CHEVROLET',
            modelo_vehiculo: 'AVEO',
            ano: '2015'
        }
    ];

    assert.deepEqual(
        filtrarProductosPorConsulta(inventory, 'sensor maf', 'Hyundai Accent'),
        [inventory[0]]
    );
    assert.deepEqual(
        filtrarProductosPorConsulta(inventory, 'rolinera delantera', 'Hyundai Accent'),
        [inventory[1]]
    );
    assert.deepEqual(
        filtrarProductosPorConsulta(inventory, 'sensor maf', 'Hyundai Accent 2014'),
        []
    );
});

test('normalizes accented Spanish words before building inventory search tokens', () => {
    assert.deepEqual(
        prepararConsultaProducto('Tendrán sensor MAF para Hyundai Accent'),
        ['SENSOR', 'MAF', 'HYUNDAI', 'ACCENT']
    );
});

test('extracts a corrected product request instead of reusing the previous option', () => {
    assert.equal(extraerConsultaCorregida('Solo la meseta'), 'meseta');
    assert.equal(extraerConsultaCorregida('Quiero solo la meseta completa Aveo'), 'meseta completa Aveo');
    assert.equal(extraerConsultaCorregida('Dame ese mismo'), '');
    assert.equal(detectarConsultaProductoRapida('Solo la meseta'), true);
    assert.equal(detectarSeleccion('Solo la meseta'), null);
});

test('replacing search results clears the old selection and preserves an additional-item cart', () => {
    const updated = actualizarSesionResultados({
        etapa: 'cantidad',
        producto: { nombre_producto: 'BUJE MESETA' },
        productoAdicional: true,
        carrito: [{ nombre_producto: 'Filtro de aceite' }]
    }, [], 'meseta');

    assert.equal(updated.etapa, 'seleccion_adicional');
    assert.deepEqual(updated.productos, []);
    assert.equal(updated.producto, undefined);
    assert.equal(updated.busquedaProducto, 'meseta');
    assert.equal(updated.carrito.length, 1);
});

test('greeting discloses AI identity and product guide asks for vehicle details', () => {
    assert.match(respuestaSaludo('Ana'), /inteligencia artificial/i);
    assert.doesNotMatch(respuestaSaludo('Ana'), /\|/);
    assert.match(respuestaSaludo('Ana'), /Mozo delantero Aveo/i);
    assert.match(respuestaPedirProducto(), /Mozo delantero Aveo/i);
});

test('cleans JSON accidentally returned by the audio model', () => {
    assert.equal(
        limpiarTranscripcion('{"accion":"buscar_producto","producto":"mozo delantero","vehiculo":"Aveo"}'),
        'mozo delantero Aveo'
    );
    assert.equal(limpiarTranscripcion('"Mozo delantero Aveo"'), 'Mozo delantero Aveo');
});

test('transcribes audio through Gemini using inline audio data', async () => {
    let request;
    const model = {
        async generateContent(payload) {
            request = payload;
            return { response: { text: () => 'Busco filtro de aceite para Toyota Corolla 2015' } };
        }
    };
    const service = new GeminiService(model);

    const transcription = await service.transcribirAudio('base64-audio', 'audio/ogg');

    assert.equal(transcription, 'Busco filtro de aceite para Toyota Corolla 2015');
    assert.equal(request.contents[0].parts[0].inlineData.mimeType, 'audio/ogg');
    assert.equal(request.contents[0].parts[0].inlineData.data, 'base64-audio');
});

test('normalizes Gemini JSON transcription responses', async () => {
    const service = new GeminiService({
        async generateContent() {
            return { response: { text: () => '{"texto":"Mozo delantero para Aveo 2012"}' } };
        }
    });

    assert.equal(
        await service.transcribirAudio('base64-audio', 'audio/ogg; codecs=opus'),
        'Mozo delantero para Aveo 2012'
    );
});

test('retries temporary audio transcription failures', async () => {
    let attempts = 0;
    const service = new GeminiService({
        async generateContent() {
            attempts++;
            if (attempts === 1) {
                const error = new Error('temporarily unavailable');
                error.status = 503;
                throw error;
            }
            return { response: { text: () => '¿Me pasas la ubicación?' } };
        }
    });

    assert.equal(await service.transcribirAudio('base64-audio', 'audio/ogg'), '¿Me pasas la ubicación?');
    assert.equal(attempts, 2);
});

test('detects obvious product searches before calling Gemini', () => {
    assert.equal(detectarConsultaProductoRapida('Necesito un filtro de aceite'), true);
    assert.equal(detectarConsultaProductoRapida('Busco amortiguador para Aveo 2012'), true);
    assert.equal(detectarConsultaProductoRapida('Necesito un mozo delantero para Aveo'), true);
    assert.equal(detectarConsultaProductoRapida('Busco una homocinética'), true);
    assert.equal(detectarConsultaProductoRapida('Hola'), false);
    assert.equal(detectarConsultaProductoRapida('¿Cuál es la ubicación?'), false);
    assert.equal(detectarConsultaProductoRapida('¿Ya llegó mi pedido?'), false);
});

test('recognizes natural voice greetings as conversation greetings', () => {
    assert.equal(esSaludoCliente('Buenos días'), true);
    assert.equal(esSaludoCliente('Buenas tardes hermano'), true);
    assert.equal(esSaludoCliente('Hola'), true);
    assert.equal(esSaludoCliente('Mozo delantero Aveo'), false);
});

test('answers brand and price follow-ups from the products already shown', () => {
    const preguntas = detectarPreguntasProducto('Hermano, ¿qué marca es esa? ¿Y en cuánto me sale?');
    const respuesta = respuestaPreguntaProducto([{
        nombre_producto: 'Mozo delantero',
        marca_repuesto: 'ACDelco',
        precio: '25.50',
        stock_actual: 4
    }], preguntas, 40);

    assert.deepEqual(preguntas, ['marca', 'precio']);
    assert.match(respuesta, /Marca: ACDelco/);
    assert.match(respuesta, /Precio: \$25\.50 \(Bs 1020\.00\)/);
    assert.doesNotMatch(respuesta, /opciones que encontramos/i);
});

test('understands natural requests to select a product already shown', () => {
    assert.deepEqual(detectarSeleccion('Dale pues, hermano, dame ese que tienes ahí, pues'), { tipo: 'primero' });
    assert.deepEqual(detectarSeleccion('Me quedo con ese mismo'), { tipo: 'primero' });
    assert.equal(detectarSeleccion('¿Qué marca es esa?'), null);
});

test('understands a quantity combined with a store-location request', () => {
    const audioTranscript = 'Pásame dos y la ubicación';

    assert.equal(detectarSolicitudUbicacion(audioTranscript), true);
    assert.equal(extraerCantidadSolicitada(audioTranscript), 2);
    assert.equal(extraerCantidadSolicitada('Dame 3 unidades, por favor'), 3);
    assert.equal(extraerCantidadSolicitada('un par y me pasas la ubicación'), 2);
    assert.equal(detectarSolicitudUbicacion('Me puede dar dos y la ubicación'), true);
    assert.equal(extraerCantidadSolicitada('Me puede dar dos y la ubicación'), 2);
    assert.equal(extraerCantidadSolicitada('¿Qué marca es esa?'), null);
});

test('recognizes common customer requests consistently for typed or transcribed messages', () => {
    assert.equal(detectarIntencion('¿Hasta qué hora trabajan?'), 'horario');
    assert.equal(detectarIntencion('Me pasas el catálogo'), 'catalogo');
    assert.equal(detectarIntencion('¿Cuál es su teléfono?'), 'telefono');
    assert.equal(detectarIntencion('¿Cómo se pide?'), 'ayuda');
    assert.equal(detectarSolicitudUbicacion('¿Dónde queda la tienda?'), true);
    assert.equal(detectarSolicitudUbicacion('Mi ubicación es en la avenida principal'), false);
});

test('bot-generated outgoing messages do not activate human mode', async () => {
    let outgoingDetectedAsBot = false;
    const sock = {
        async sendMessage(jid, content) {
            outgoingDetectedAsBot = esMensajeDelBot({
                key: { id: 'bot-message-1', remoteJid: jid },
                message: { conversation: content.text }
            });
            return { key: { id: 'bot-message-1' } };
        }
    };
    const esMensajeDelBot = rastrearMensajesSalientes(sock);

    await sock.sendMessage('cliente@s.whatsapp.net', { text: 'Hola, soy la IA.' });

    assert.equal(outgoingDetectedAsBot, true);
    assert.equal(esMensajeDelBot({
        key: { id: 'manual-message-1', remoteJid: 'cliente@s.whatsapp.net' },
        message: { conversation: 'Respondió una persona.' }
    }), false);
});
