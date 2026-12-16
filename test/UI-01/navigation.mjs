export async function openSection(page,name){
 const button=' [data-arg="'+name+'"]'
 if(['chat','changes','terminal','recovery'].includes(name))return page.click('#tabs'+button)
 if(['usage','execution','tests'].includes(name)){
   await page.click('#tabs [data-arg="'+(name==='tests'?'changes':'recovery')+'"]')
   return page.click('#content .sections'+button)
 }
 await page.click('#taskSettings')
 await page.click('#taskOptions'+button)
}
