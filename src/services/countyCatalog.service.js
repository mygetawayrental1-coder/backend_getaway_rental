// Stable Census codes; legacy city IDs remain unchanged.
async function validatePropertyCounty(client, cityId, raw) {
    if (raw == null || raw === '') return null;
    const geoid = String(raw);
    if (!/^\d{5}$/.test(geoid) || !cityId) throw Object.assign(new Error('Select a valid county and city.'), {status:400});
    const [county, city, links] = await Promise.all([
        client.usCounty.findUnique({where:{geoid},include:{state:true}}),
        client.location.findUnique({where:{id:cityId}}),
        client.countyCity.findMany({where:{cityId},select:{countyGeoid:true}})
    ]);
    if (!county || !county.state.isActive || !city || city.type !== 'CITY' || !city.isActive || city.parentId !== county.stateId ||
        (links.length && !links.some(l=>l.countyGeoid===geoid))) {
        throw Object.assign(new Error('The city is not in the selected county. Choose another county or contact support to update the location catalog.'), {status:400});
    }
    return geoid;
}
module.exports={validatePropertyCounty};
