// A page for looking over what the app knows about keyboards, drawn with the
// app's own components: the shapes keyboards are drawn as, and the controller
// boards. Only served by the dev server (`npm run dev`, then /review.html):
// the app's build leaves it out.
import { createApp } from 'vue'
import '../style.css'
import Review from './Review.vue'

createApp(Review).mount('#app')
