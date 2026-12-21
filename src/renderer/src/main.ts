import { createApp } from 'vue'
import { createPinia } from 'pinia'
import naive from 'naive-ui'
import App from './App.vue'

// naive-ui 全量注册：各视图模板直接使用 n-xxx 组件
createApp(App).use(createPinia()).use(naive).mount('#app')
