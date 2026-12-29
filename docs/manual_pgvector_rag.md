# Manual técnico: búsqueda semántica con pgvector y RAG

## 1. Qué es un embedding

Un embedding es una representación numérica de un texto: una lista ordenada de números de punto flotante que captura su significado. Los modelos de embeddings se entrenan para que textos con sentido parecido queden cerca en un espacio de muchas dimensiones, aunque no compartan palabras. Por ejemplo, las frases "cómo cambio mi contraseña" y "olvidé mis credenciales de acceso" producen vectores cercanos, mientras que "receta de tarta de manzana" queda lejos de ambas.

El modelo text-embedding-3-small de OpenAI devuelve vectores de 1536 dimensiones por defecto. Cada dimensión no tiene un significado legible por separado; lo que importa es la geometría del conjunto: la distancia o el ángulo entre dos vectores indica cuánto se parecen los textos que representan. Todos los textos de una misma colección deben generarse con el mismo modelo, porque vectores de modelos distintos no son comparables entre sí.

## 2. Medidas de similitud

Para comparar dos vectores se usa una métrica. Las tres más comunes son la distancia euclidiana (L2), el producto interno y la distancia de coseno. La distancia de coseno mide el ángulo entre los vectores e ignora su longitud, por lo que resulta la opción habitual para texto. La similitud de coseno se calcula como uno menos la distancia de coseno: vale uno cuando los vectores apuntan en la misma dirección, cero cuando son ortogonales y menos uno cuando son opuestos.

En pgvector cada métrica tiene su operador: el operador de distancia euclidiana, el operador de producto interno negativo y el operador de distancia de coseno, que se escribe con los símbolos menor, igual y mayor. Un error frecuente es crear el índice con una clase de operadores y consultar con otra métrica: el índice existe, pero el planificador no puede usarlo y la consulta termina recorriendo toda la tabla.

## 3. La extensión pgvector

pgvector agrega a PostgreSQL el tipo de dato vector y operadores para buscar vecinos cercanos. Se activa con una sentencia de creación de extensión y luego se declara una columna indicando la cantidad de dimensiones, por ejemplo una columna de tipo vector con 1536 dimensiones. La ventaja principal es que los vectores viven junto a los datos relacionales: se pueden combinar filtros por metadatos, uniones y transacciones con la búsqueda semántica, sin mantener una base vectorial separada.

En Supabase la extensión se instala en el esquema extensions, que ya forma parte de la ruta de búsqueda de la base. Conviene guardar siempre el texto original y sus metadatos en la misma fila que el vector. Si solo se guarda el vector, la búsqueda devuelve números y el sistema no puede mostrar ni entregar al modelo de lenguaje el contenido que encontró.

## 4. Índices para búsqueda aproximada

Sin índice, una consulta de vecinos cercanos compara el vector de la pregunta con todas las filas. Eso es exacto pero lento cuando la tabla crece. Los índices aproximados sacrifican un poco de precisión, llamada recall, a cambio de responder en milisegundos.

pgvector ofrece dos tipos. IVFFlat divide los vectores en listas mediante agrupamiento y, al consultar, solo revisa algunas listas; requiere que la tabla ya tenga datos al crearlo y exige ajustar la cantidad de listas y de sondas. HNSW, en cambio, construye un grafo jerárquico de capas: las capas superiores tienen pocos nodos y permiten saltar rápido hacia la zona correcta, y la capa inferior contiene todos los vectores. HNSW suele ofrecer mejor equilibrio entre velocidad y recall, no necesita datos previos y se actualiza con cada inserción, a costa de usar más memoria y de construirse más despacio.

Dos parámetros controlan la construcción del grafo HNSW. El parámetro m define cuántas conexiones mantiene cada nodo: valores mayores mejoran el recall con dimensiones altas, pero consumen más memoria. El parámetro ef_construction define cuántos candidatos se evalúan al insertar cada nodo: valores mayores producen un grafo de mejor calidad y solo se pagan al indexar. En consulta existe además el parámetro ef_search, que controla cuántos candidatos explora cada búsqueda y se puede subir en la sesión cuando se necesita más precisión.

## 5. Fragmentación de documentos

Los modelos de embeddings tienen un límite de entrada y, sobre todo, un vector representa mejor una idea concreta que un documento entero. Por eso los textos largos se dividen en fragmentos, llamados chunks, antes de generar los vectores. Un fragmento demasiado corto pierde contexto; uno demasiado largo mezcla temas y diluye la señal. Para texto técnico en español, un rango de quinientos a ochocientos caracteres suele dar buenos resultados.

Cuando se corta un texto en un punto arbitrario, una idea puede quedar partida entre dos fragmentos. Para mitigarlo se usa solapamiento, también llamado overlap: los últimos caracteres de un fragmento se repiten al comienzo del siguiente. Un solapamiento de unos cien caracteres conserva el hilo del discurso sin duplicar demasiado contenido. También conviene cortar en límites naturales, como el final de una oración o un espacio entre palabras, y nunca en la mitad de una palabra.

Cada fragmento debe guardar metadatos que permitan rastrear su origen: el nombre del documento fuente y la posición del fragmento dentro de él. Con esa información se puede citar la fuente de una respuesta y reconstruir el contexto cercano cuando haga falta.

## 6. Generación de embeddings por lotes

Las API de embeddings aceptan una lista de textos en una sola solicitud. Enviar los fragmentos en lotes reduce la cantidad de llamadas, el tiempo total y la probabilidad de alcanzar límites de velocidad. Un lote de diez a veinte fragmentos es razonable: lotes enormes pueden superar el tamaño máximo permitido de la solicitud y provocar errores como carga demasiado grande.

La respuesta de la API incluye un objeto de datos con un elemento por cada texto enviado, cada uno con su índice, y un objeto de uso con la cantidad de tokens consumidos. Es importante respetar el índice para asociar cada vector con su fragmento original, y verificar que la cantidad de dimensiones coincida con la declarada en la columna de la tabla. Si una llamada falla por un error transitorio, conviene reintentar con una espera creciente en lugar de repetir de inmediato.

## 7. Carga masiva en la base

Una vez generados los vectores, se insertan en la tabla en lotes. Insertar fila por fila obliga a una ida y vuelta de red por cada registro; enviar decenas de filas en una sola solicitud es mucho más eficiente. Para que el proceso sea repetible conviene usar una operación de upsert con una clave determinista, derivada por ejemplo del nombre del documento y del número de fragmento. Así, si el script se ejecuta dos veces, las filas se actualizan en lugar de duplicarse.

Los vectores viajan en formato de texto con corchetes y valores separados por comas, y la base los convierte al tipo vector. La clave de servicio de Supabase ignora las políticas de seguridad por fila, por lo que solo debe usarse en el servidor y nunca en código que corre en el navegador ni en repositorios públicos.

## 8. Recuperación y generación aumentada

RAG significa generación aumentada por recuperación. Cuando llega una pregunta, el sistema genera su embedding con el mismo modelo, busca los fragmentos más cercanos en la base y los incluye como contexto en la solicitud al modelo de lenguaje. El modelo responde apoyándose en esa información en lugar de depender solo de lo que aprendió durante su entrenamiento, lo que reduce las respuestas inventadas y permite trabajar con datos privados o actualizados.

La calidad de un sistema RAG depende de cada eslabón de la cadena: la limpieza de los documentos, el tamaño y el solapamiento de los fragmentos, el modelo de embeddings, el índice y el umbral de similitud. Un umbral muy alto devuelve pocos resultados y puede dejar al modelo sin contexto; uno muy bajo mete ruido. Por eso se recomienda medir con preguntas reales y ajustar los parámetros con evidencia, no por intuición.
