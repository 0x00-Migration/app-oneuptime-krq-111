const button = document.querySelector('#refresh-health')
const output = document.querySelector('#runtime-status')

async function checkHealth() {
  button.disabled = true
  output.textContent = 'Checking the local adapter…'

  try {
    const response = await fetch('/api/health', { headers: { accept: 'application/json' } })
    const health = await response.json()

    if (!response.ok) {
      throw new Error(health.message || `Adapter returned HTTP ${response.status}`)
    }

    output.textContent = `Adapter healthy. Persistent storage is initialized for upstream ${health.upstreamVersion}.`
  } catch (error) {
    output.textContent = `Health check failed: ${error instanceof Error ? error.message : String(error)}`
  } finally {
    button.disabled = false
  }
}

button.addEventListener('click', checkHealth)
