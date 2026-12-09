// Receives `frames` events while a map is still capturing. The server closes the
// stream once capture finishes; the browser would otherwise reconnect.
export function watchFrameStream(apply) {
  const stream = new EventSource('./frame-events')
  stream.addEventListener('frames', event => {
    const update = JSON.parse(event.data)
    apply(update)
    if (update.capturing === false) stream.close()
  })
  window.addEventListener('pagehide', () => stream.close())
  return stream
}
