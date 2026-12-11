import { BrowserRouter, Routes, Route } from 'react-router-dom'
import GameView from './pages/GameView'
import AdminPanel from './pages/AdminPanel'
import Home from './pages/Home'
import NotFound from './pages/NotFound'
import RaffleEntry from './pages/RaffleEntry'

const App = () => (
  <BrowserRouter>
    <Routes>
      <Route path="/" element={<Home />} />
      <Route path="/admin" element={<AdminPanel />} />
      <Route path="/:slug/admin" element={<AdminPanel />} />
      <Route path="/:slug/entry" element={<RaffleEntry />} />
      <Route path="/:slug/kiosk" element={<GameView />} />
      <Route path="/:slug" element={<GameView />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  </BrowserRouter>
)

export default App
